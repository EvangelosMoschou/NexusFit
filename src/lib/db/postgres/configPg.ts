import { defaultGymConfig } from "@/config/gymConfig";
import type { GymConfig } from "@/types";
import { Repository } from "../repository";
import type { PgQueryable, TenantDb } from "./client";

// The admin-editable gym configuration, stored as ONE JSONB row in `site_config`
// under `gym_config`.
//
// Reading is not a decode: it is a MERGE. The saved config is spread over the
// current defaults, then the legal disclosures are repaired — mandatory titles
// are forced back to their current default bodies, custom sections are preserved,
// and sections introduced after the save are appended. A template address from a
// previous release is migrated, and stale coordinates are hidden. That merge
// decides what every member reads in the Terms and Privacy modals, so it is
// reproduced here from `src/lib/db/gymConfig.ts` branch for branch, in the same
// order. It lives in a PURE function so every branch is testable without a
// database, and the repository below can only ever call it.
//
// Storage shape: the value is a JSONB object with `GymConfig`'s top-level keys.
// An absent row means "this tenant has never saved a config" and resolves to the
// defaults, which is also what a row written by an older release resolves to once
// the merge has run.

/** Titles whose bodies are legal obligations, not content the admin may edit. */
const MANDATORY_PRIVACY_TITLES = new Set([
  "3. Cookies & Τοπική Αποθήκευση",
  "5. Διατήρηση Δεδομένων",
  "7. Ασφάλεια",
]);

/** The address shipped by the previous template release. */
const PREVIOUS_TEMPLATE_ADDRESS = "Λεωφόρος Βουλιαγμένης 128, Γλυφάδα";

/** The city that, together with the address, identifies the old template. */
const PREVIOUS_TEMPLATE_CITY = "Αθήνα";

/** The `site_config` key holding the config blob. */
export const GYM_CONFIG_KEY = "gym_config";

type LegalSection = GymConfig["legal"]["tos"][number];

/**
 * Merges saved privacy sections over the current defaults.
 *
 * Walk the DEFAULT sections in order: a mandatory title always uses the default
 * body; anything else uses the saved section with the same title when one exists,
 * else the default. Sections the defaults do not know are then appended in their
 * saved order, so a tenant's custom disclosure survives. Default order is kept
 * deliberately — the numbering in the titles is reader-facing and must not be
 * reshuffled by an admin's save order.
 */
export function mergePrivacySections(saved: unknown): LegalSection[] {
  const defaults = defaultGymConfig.legal.privacy;
  if (!Array.isArray(saved)) return defaults;

  const savedSections = saved as LegalSection[];
  const savedByTitle = new Map(savedSections.map((section) => [section.title, section]));
  const defaultTitles = new Set(defaults.map((section) => section.title));

  return [
    ...defaults.map((section) =>
      MANDATORY_PRIVACY_TITLES.has(section.title)
        ? section
        : (savedByTitle.get(section.title) ?? section)
    ),
    ...savedSections.filter((section) => !defaultTitles.has(section.title)),
  ];
}

/**
 * Merges saved terms sections over the current defaults.
 *
 * Terms are additive and keep the admin's order: the saved sections come first
 * verbatim, then any default section whose title is missing is appended. This is
 * intentionally asymmetric with privacy — terms have no mandatory title, so a
 * saved body is never overridden.
 */
export function mergeTosSections(saved: unknown): LegalSection[] {
  const defaults = defaultGymConfig.legal.tos;
  if (!Array.isArray(saved)) return defaults;

  const savedSections = saved as LegalSection[];
  const titles = new Set(savedSections.map((section) => section.title));
  return [...savedSections, ...defaults.filter((section) => !titles.has(section.title))];
}

/**
 * The full read-side merge. Pure: same input, same output, no I/O.
 *
 * `saved` is treated as untrusted: a row may predate fields, have been written by
 * an older release, or be hand-edited.
 */
export function mergeGymConfig(saved: Partial<GymConfig> | null | undefined): GymConfig {
  if (!saved || typeof saved !== "object") return defaultGymConfig;

  const merged: GymConfig = { ...defaultGymConfig, ...saved };

  // Legal sections are repaired before the address migration: the migration may
  // rewrite the controller section the merge just produced.
  const sectionDelta = saved.legal as Partial<GymConfig["legal"]> | undefined;
  merged.legal = {
    tos: mergeTosSections(sectionDelta?.tos),
    privacy: mergePrivacySections(sectionDelta?.privacy),
  };

  // Move the previous template's default address (Athens) to the current White
  // Tower template, but never overwrite a custom address.
  const migratedTemplateAddress =
    saved.address === PREVIOUS_TEMPLATE_ADDRESS && saved.city === PREVIOUS_TEMPLATE_CITY;

  if (migratedTemplateAddress) {
    merged.address = defaultGymConfig.address;
    merged.city = defaultGymConfig.city;
    // A phone the admin set survives; only the untouched template default is
    // replaced. An empty/absent phone counts as untouched, as in SQLite.
    if (!saved.phone) merged.phone = defaultGymConfig.phone;
    merged.latitude = defaultGymConfig.latitude;
    merged.longitude = defaultGymConfig.longitude;

    const controller = merged.legal.privacy.find((section) => section.title.startsWith("1."));
    if (controller?.body.includes("Λεωφόρος Βουλιαγμένης 128")) {
      const defaultController = defaultGymConfig.legal.privacy.find((section) =>
        section.title.startsWith("1.")
      );
      merged.legal.privacy = merged.legal.privacy.map((section) =>
        section === controller ? (defaultController ?? section) : section
      );
    }
  }

  // Do not point an older custom saved address at the new template coordinates:
  // coordinates that were never saved are hidden rather than inherited, so a
  // custom address does not silently claim the template's map pin.
  if (
    !migratedTemplateAddress &&
    saved.address &&
    (saved.latitude === undefined || saved.longitude === undefined)
  ) {
    merged.latitude = undefined;
    merged.longitude = undefined;
  }

  return merged;
}

/**
 * Serialises a config for storage exactly as SQLite's `JSON.stringify` did.
 *
 * Dropping `undefined`-valued keys is load-bearing: the stale-coordinate rule
 * keys off `saved.latitude === undefined`, so a hidden coordinate must be ABSENT
 * from the row, not stored as `null`. Writing `null` would make the next read see
 * `saved.latitude !== undefined` and resurrect the template's coordinates under a
 * custom address.
 */
export function serialiseGymConfig(config: GymConfig): string {
  return JSON.stringify(config);
}

interface ConfigRow {
  value: unknown;
}

/**
 * Reads and merges the tenant's config on an already-scoped connection.
 *
 * JSONB arrives already parsed on both drivers; a driver that hands back raw text
 * is still accepted so a driver change cannot silently discard every saved
 * setting. A missing row resolves to the defaults.
 */
async function readConfig(client: PgQueryable): Promise<GymConfig> {
  const result = await client.query<ConfigRow>(
    `SELECT value
       FROM site_config
      WHERE tenant_id = current_setting('app.tenant_id', true)
        AND key = $1`,
    [GYM_CONFIG_KEY]
  );

  const row = result.rows[0];
  if (!row || row.value === null || row.value === undefined) return defaultGymConfig;

  const parsed =
    typeof row.value === "string" ? (JSON.parse(row.value) as Partial<GymConfig>) : row.value;
  return mergeGymConfig(parsed as Partial<GymConfig>);
}

/** Builds the gym-config methods bound to one tenant. */
export function createConfigRepository(
  run: TenantDb["run"]
): Pick<Repository, "getGymConfig" | "updateGymConfig"> {
  /**
   * The config with the legal and address repairs applied.
   *
   * A missing row, an unparseable value and a failed query all resolve to the
   * defaults, matching `gymConfig.ts`: a broken config row must render the gym's
   * standard content, not a 500.
   */
  async function getGymConfig(): Promise<GymConfig> {
    try {
      return await run((client) => readConfig(client));
    } catch (err) {
      console.error("[postgres] getGymConfig failed:", err);
      return defaultGymConfig;
    }
  }

  /**
   * Persists a partial config over the CURRENT merged config.
   *
   * Reading the merged config first is what SQLite did, and it is not incidental:
   * a patch is applied on top of the repaired legal sections, so an admin changing
   * only `gymName` does not freeze a stale disclosure into the row. The read and
   * the write share one transaction, so a concurrent save cannot interleave
   * between them.
   */
  async function updateGymConfig(config: Partial<GymConfig>): Promise<boolean> {
    try {
      await run(async (client) => {
        const current = await readConfig(client);
        const merged: GymConfig = { ...current, ...config };
        await client.query(
          `INSERT INTO site_config (tenant_id, key, value, updated_at)
           VALUES (current_setting('app.tenant_id', true), $1, $2::jsonb, $3)
           ON CONFLICT (tenant_id, key) DO UPDATE SET
             value = excluded.value,
             updated_at = excluded.updated_at`,
          [GYM_CONFIG_KEY, serialiseGymConfig(merged), new Date()]
        );
      });
      return true;
    } catch (err) {
      console.error("[postgres] updateGymConfig failed:", err);
      return false;
    }
  }

  return { getGymConfig, updateGymConfig };
}
