import { describe, expect, it } from "vitest";
import { defaultGymConfig } from "@/config/gymConfig";
import {
  mergeGymConfig,
  mergePrivacySections,
  mergeTosSections,
  serialiseGymConfig,
} from "./configPg";

// The gym config is not a blob that is decoded — it is stored data that is
// REPAIRED on every read: mandatory legal titles are forced back to their current
// default bodies, custom sections survive, sections introduced after the save are
// appended, a previous template address is migrated, and stale coordinates are
// hidden.
//
// What a member reads in the Terms and Privacy modals is the output of that
// merge, so this file is the contract. Every branch of
// `src/lib/db/gymConfig.ts` is pinned here, including the assertions ported from
// the SQLite characterisation tests in `src/lib/sqliteDb.test.ts`. The
// pure-function form is deliberate: the merge has no I/O, so each branch is
// reachable without a database, and the repository (covered in
// `contentPg.test.ts`) can only ever call this one implementation.

/** The body of one privacy section, by title. */
function privacyBody(
  config: { legal: { privacy: Array<{ title: string; body: string }> } },
  title: string
) {
  return config.legal.privacy.find((section) => section.title === title)?.body;
}

describe("gym config merge", () => {
  it("returns the defaults when nothing is saved", () => {
    // A fresh tenant has no row at all; the same value covers an unparseable one.
    expect(mergeGymConfig(null)).toBe(defaultGymConfig);
    expect(mergeGymConfig(undefined)).toBe(defaultGymConfig);
  });

  it("spreads a saved config over the defaults, keeping unsaved fields", () => {
    // This is why the read merges rather than decodes: a config persisted before
    // a field existed must still resolve that field.
    const merged = mergeGymConfig({ gymName: "CUSTOM", capacity: 120 });
    expect(merged.gymName).toBe("CUSTOM");
    expect(merged.capacity).toBe(120);
    expect(merged.address).toBe(defaultGymConfig.address);
    expect(merged.workingHours).toEqual(defaultGymConfig.workingHours);
  });

  it("merges mandatory legal disclosures into an older saved config", () => {
    // PORTED from sqliteDb.test.ts: "merges mandatory legal disclosures into an
    // older saved config". An older row carries a stale body for a mandatory
    // disclosure; what members are told about retention must not depend on when
    // the gym last opened the settings page.
    const merged = mergeGymConfig({
      legal: {
        tos: [{ title: "1. Γενικοί Όροι", body: "custom tos" }],
        privacy: [
          { title: "1. Υπεύθυνος Επεξεργασίας", body: "custom owner" },
          { title: "5. Διατήρηση Δεδομένων", body: "OLD RETENTION" },
          { title: "10. Custom", body: "keep me" },
        ],
      },
    });

    // The stale body is replaced by the current default.
    expect(privacyBody(merged, "5. Διατήρηση Δεδομένων")).toContain("self-service");
    expect(privacyBody(merged, "5. Διατήρηση Δεδομένων")).not.toBe("OLD RETENTION");

    // Sections introduced after the save are appended.
    expect(merged.legal.privacy.some((s) => s.title === "8. Λογαριασμοί Προσωπικού")).toBe(true);
    expect(merged.legal.privacy.some((s) => s.title === "10. Αρχείο Ενεργειών")).toBe(true);

    // A custom section the defaults do not know is preserved.
    expect(merged.legal.privacy.some((s) => s.title === "10. Custom")).toBe(true);

    // A non-mandatory title keeps the admin's body.
    expect(privacyBody(merged, "1. Υπεύθυνος Επεξεργασίας")).toBe("custom owner");

    // Terms keep the admin's custom body: there is no mandatory terms title.
    expect(merged.legal.tos.find((s) => s.title === "1. Γενικοί Όροι")?.body).toBe("custom tos");
  });

  it("keeps default privacy order and appends unknown sections last", () => {
    // The titles are numbered and reader-facing, so a saved order must not
    // reshuffle them.
    const merged = mergeGymConfig({
      legal: {
        tos: [{ title: "1. Γενικοί Όροι", body: "x" }],
        privacy: [
          { title: "10. Custom", body: "keep me" },
          { title: "1. Υπεύθυνος Επεξεργασίας", body: "custom owner" },
        ],
      },
    });

    const titles = merged.legal.privacy.map((s) => s.title);
    const defaultTitles = defaultGymConfig.legal.privacy.map((s) => s.title);
    // Everything the defaults know appears in the defaults' order…
    expect(titles.slice(0, defaultTitles.length)).toEqual(defaultTitles);
    // …and the custom section is appended at the end.
    expect(titles[titles.length - 1]).toBe("10. Custom");
  });

  it("appends missing terms sections after the saved ones", () => {
    // Terms are additive and keep the admin's order — deliberately asymmetric
    // with privacy, which is default-ordered and forced.
    const merged = mergeGymConfig({
      legal: { tos: [{ title: "1. Γενικοί Όροι", body: "custom tos" }], privacy: [] },
    });

    expect(merged.legal.tos[0]).toEqual({ title: "1. Γενικοί Όροι", body: "custom tos" });
    expect(merged.legal.tos.some((s) => s.title === "2. Ιατρική Βεβαίωση & Ασφάλεια")).toBe(true);
    expect(merged.legal.tos).toHaveLength(defaultGymConfig.legal.tos.length);
  });

  it("uses the defaults when no legal key was ever saved", () => {
    const merged = mergeGymConfig({ gymName: "OLD RELEASE" });
    expect(merged.legal).toEqual(defaultGymConfig.legal);
  });

  it("falls back to the defaults for a malformed saved legal value", () => {
    // The row is untrusted: written by an older release, or hand-edited.
    expect(mergeGymConfig({ legal: "nonsense" as never }).legal).toEqual(defaultGymConfig.legal);

    const partial = mergeGymConfig({ legal: { tos: [] } as never });
    expect(partial.legal.tos).toEqual(defaultGymConfig.legal.tos);
    expect(partial.legal.privacy).toEqual(defaultGymConfig.legal.privacy);
  });

  it("migrates the old template address and replaces untouched contact details", () => {
    // PORTED from sqliteDb.test.ts: "migrates the old template address and hides
    // stale coordinates for custom addresses" (first half). The old Athens
    // template is rewritten to the current one, and untouched phone/coordinates
    // follow it.
    const merged = mergeGymConfig({
      address: "Λεωφόρος Βουλιαγμένης 128, Γλυφάδα",
      city: "Αθήνα",
      phone: undefined,
      latitude: undefined,
      longitude: undefined,
    });

    expect(merged.address).toBe(defaultGymConfig.address);
    expect(merged.city).toBe(defaultGymConfig.city);
    expect(merged.latitude).toBe(defaultGymConfig.latitude);
    expect(merged.longitude).toBe(defaultGymConfig.longitude);
    expect(merged.phone).toBe(defaultGymConfig.phone);
  });

  it("keeps a phone the admin set while migrating the template address", () => {
    // `if (!saved.phone)` — only an untouched/absent phone is replaced.
    const merged = mergeGymConfig({
      address: "Λεωφόρος Βουλιαγμένης 128, Γλυφάδα",
      city: "Αθήνα",
      phone: "210 999 999",
    });
    expect(merged.phone).toBe("210 999 999");
    expect(merged.address).toBe(defaultGymConfig.address);
  });

  it("does not migrate a custom address, and hides unsaved coordinates", () => {
    // PORTED from sqliteDb.test.ts (second half). A custom address must never
    // inherit the template's map pin.
    const merged = mergeGymConfig({
      address: "Οδός Παραδείγματος 10",
      city: "Πάτρα",
      latitude: undefined,
      longitude: undefined,
    });

    expect(merged.address).toBe("Οδός Παραδείγματος 10");
    expect(merged.city).toBe("Πάτρα");
    expect(merged.latitude).toBeUndefined();
    expect(merged.longitude).toBeUndefined();
  });

  it("keeps coordinates saved alongside a custom address", () => {
    const merged = mergeGymConfig({
      address: "Οδός Παραδείγματος 10",
      city: "Πάτρα",
      latitude: 38.2466,
      longitude: 21.7346,
    });
    expect(merged.latitude).toBe(38.2466);
    expect(merged.longitude).toBe(21.7346);
  });

  it("does not migrate an address that matches the old street but not the old city", () => {
    // Both halves identify the template; the same street in another city is a
    // real custom address.
    const merged = mergeGymConfig({
      address: "Λεωφόρος Βουλιαγμένης 128, Γλυφάδα",
      city: "Πάτρα",
      latitude: 38.2466,
      longitude: 21.7346,
    });
    expect(merged.address).toBe("Λεωφόρος Βουλιαγμένης 128, Γλυφάδα");
    expect(merged.city).toBe("Πάτρα");
  });

  it("hides both coordinates when only one was saved", () => {
    // SQLite's rule is `latitude === undefined || longitude === undefined`, so
    // saving one hides both rather than pairing a new value with a stale one.
    const merged = mergeGymConfig({
      address: "Οδός Παραδείγματος 10",
      latitude: 38.2466,
      longitude: undefined,
    });
    expect(merged.latitude).toBeUndefined();
    expect(merged.longitude).toBeUndefined();
  });

  it("does not hide coordinates for a saved config with no address", () => {
    // `saved.address` is falsy, so the stale-coordinate rule does not apply.
    const merged = mergeGymConfig({ city: "Πάτρα" });
    expect(merged.latitude).toBe(defaultGymConfig.latitude);
    expect(merged.longitude).toBe(defaultGymConfig.longitude);
  });

  it("replaces the privacy controller section when it still names the old address", () => {
    // The controller disclosure carries the postal address, so migrating the
    // address without migrating this text would print a different address in the
    // Privacy modal than the one in the footer.
    const merged = mergeGymConfig({
      address: "Λεωφόρος Βουλιαγμένης 128, Γλυφάδα",
      city: "Αθήνα",
      legal: {
        tos: [],
        privacy: [
          {
            title: "1. Υπεύθυνος Επεξεργασίας",
            body: "Υπεύθυνος επεξεργασίας είναι …, Λεωφόρος Βουλιαγμένης 128, Αθήνα.",
          },
        ],
      },
    });

    const controller = merged.legal.privacy.find((s) => s.title.startsWith("1."));
    expect(controller?.body).not.toContain("Λεωφόρος Βουλιαγμένης 128");
    expect(controller?.body).toContain(defaultGymConfig.address);
  });

  it("leaves a controller section that never named the old address alone", () => {
    const merged = mergeGymConfig({
      address: "Λεωφόρος Βουλιαγμένης 128, Γλυφάδα",
      city: "Αθήνα",
      legal: {
        tos: [],
        privacy: [{ title: "1. Υπεύθυνος Επεξεργασίας", body: "custom owner" }],
      },
    });
    expect(privacyBody(merged, "1. Υπεύθυνος Επεξεργασίας")).toBe("custom owner");
  });

  it("exposes the two section mergers directly", () => {
    // Exported so the repository and these tests share ONE implementation.
    expect(mergePrivacySections(undefined)).toBe(defaultGymConfig.legal.privacy);
    expect(mergeTosSections(undefined)).toBe(defaultGymConfig.legal.tos);

    const privacy = mergePrivacySections([
      { title: "5. Διατήρηση Δεδομένων", body: "STALE" },
      { title: "99. Custom", body: "kept" },
    ]);
    expect(privacy.find((s) => s.title === "5. Διατήρηση Δεδομένων")?.body).not.toBe("STALE");
    expect(privacy.some((s) => s.title === "99. Custom")).toBe(true);
  });

  it("forces every mandatory title, not just the retention one", () => {
    // The mandatory set is three titles; a regression that forced only one would
    // otherwise pass every test above.
    const merged = mergeGymConfig({
      legal: {
        tos: [],
        privacy: [
          { title: "3. Cookies & Τοπική Αποθήκευση", body: "STALE COOKIES" },
          { title: "5. Διατήρηση Δεδομένων", body: "STALE RETENTION" },
          { title: "7. Ασφάλεια", body: "STALE SECURITY" },
        ],
      },
    });

    const defaults = defaultGymConfig.legal.privacy;
    for (const title of [
      "3. Cookies & Τοπική Αποθήκευση",
      "5. Διατήρηση Δεδομένων",
      "7. Ασφάλεια",
    ]) {
      expect(privacyBody(merged, title)).toBe(defaults.find((s) => s.title === title)?.body);
    }
  });

  it("serialises a hidden coordinate as an absent key, not null", () => {
    // Load-bearing: the stale-coordinate rule keys off `=== undefined`, so a
    // stored `null` would make the next read see a defined coordinate and
    // resurrect the template's map pin under a custom address.
    const merged = mergeGymConfig({ address: "Οδός Παραδείγματος 10" });
    const stored = JSON.parse(serialiseGymConfig(merged)) as Record<string, unknown>;
    expect("latitude" in stored).toBe(false);
    expect("longitude" in stored).toBe(false);

    // The round trip through that stored shape stays hidden.
    expect(mergeGymConfig(stored as never).latitude).toBeUndefined();
  });

  it("round-trips a full config through serialise and merge unchanged", () => {
    // The save path stores the merged config; reading it back must be a no-op,
    // or every admin save would drift the config a little further.
    const stored = JSON.parse(serialiseGymConfig(defaultGymConfig)) as never;
    expect(mergeGymConfig(stored)).toEqual(defaultGymConfig);
  });
});
