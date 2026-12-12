import { GeneratedWorkoutPlan, GymConfig } from "@/types";
import {
  DbAdminMember,
  DbLeadInquiry,
  DbMedia,
  DbVisit,
  InsideMember,
  MediaInput,
  MediaWithData,
  AccessAlert,
  AccessEvent,
  AccessEventWithMember,
  AuditFilters,
  AuditInput,
  AuditPage,
  FloorPlanPayload,
  MemberAccess,
  MemberNotification,
  MemberNotificationInput,
  MemberSession,
  DbMemberSession,
  MemberSessionInput,
  StaffAccount,
  DbStaffSession,
  DbMemberAvatar,
  MemberAvatarMeta,
  MemberAvatarInput,
  StaffSessionInput,
  StaffInput,
  StaffUpdate,
  VisitWithMember,
  DbStaffAccount,
  ExerciseLogInput,
  ExerciseLogRow,
  MemberUpdateInput,
  MemberUpdateResult,
} from "./types";

export type LeadStatus = "pending" | "contacted" | "registered";

export interface LeadInput {
  fullName: string;
  email: string;
  phone?: string;
  goal?: string;
  preferredPlan?: string;
  notes?: string;
}

export interface MemberInput {
  id?: string;
  memberCode: string;
  fullName: string;
  email: string;
  pinCode: string;
  tierName: string;
  hasAIAccess: boolean;
  subscriptionStatus: string;
  expiresAt: string;
}

export interface MemberExport {
  member: DbAdminMember | null;
  plans: GeneratedWorkoutPlan[];
}

// The single seam between the application and its storage.
//
// Every method is async so that swapping the sync `node:sqlite` driver for an
// async one (e.g. Postgres) means writing a new implementation of this interface
// only — no route or component changes.
export interface Repository {
  // Gym configuration (white-label content)
  getGymConfig(): Promise<GymConfig>;
  updateGymConfig(config: Partial<GymConfig>): Promise<boolean>;

  // Gym floor plan (one opaque, gzipped payload per tenant; format owned by the
  // codec at the HTTP boundary, never by this layer)
  /** The stored payload, decompressed and ready for the codec; null when unsaved. */
  getFloorPlanPayload(): Promise<FloorPlanPayload>;
  /** Compresses and stores `payload`, replacing any previous one. */
  saveFloorPlanPayload(payload: Uint8Array): Promise<boolean>;
  deleteFloorPlan(): Promise<boolean>;

  // Media library (gallery photos)
  listMedia(): Promise<DbMedia[]>;
  getMedia(id: string): Promise<MediaWithData | null>;
  saveMedia(input: MediaInput): Promise<DbMedia | null>;
  deleteMedia(id: string): Promise<boolean>;

  // Gym occupancy (check-in / check-out)
  getOccupancy(): Promise<{ inside: number; capacity: number }>;
  getInsideMembers(): Promise<InsideMember[]>;
  getRecentVisits(limit?: number): Promise<VisitWithMember[]>;
  getVisitIntervalsSince(
    since: string
  ): Promise<Array<{ checked_in_at: string; checked_out_at: string | null }>>;
  getMemberVisits(memberId: string, limit?: number): Promise<DbVisit[]>;
  getMemberVisitCount(memberId: string, days?: number): Promise<number>;
  getMemberVisitStatus(memberId: string): Promise<{ inside: boolean; since: string | null }>;
  getReentryCooldownSeconds(memberId: string): Promise<number>;
  getLastCheckoutAt(memberId: string): Promise<string | null>;
  recordAccessEvent(
    memberId: string,
    eventType: string,
    details?: Record<string, unknown>
  ): Promise<boolean>;
  countAccessEvents(memberId: string, days?: number): Promise<number>;
  listMemberAccessEvents(memberId: string, limit?: number): Promise<AccessEvent[]>;
  listAccessAlerts(threshold?: number, days?: number): Promise<AccessAlert[]>;
  listRecentAccessEvents(limit?: number): Promise<AccessEventWithMember[]>;
  purgeAccessEvents(days?: number): Promise<number>;
  touchMemberVisit(memberId: string): Promise<boolean>;
  checkInMember(memberId: string): Promise<{
    status: "in" | "already_in" | "unknown";
    visit?: DbVisit;
  }>;
  checkOutMember(memberId: string): Promise<{ status: "out" | "not_in"; visit?: DbVisit }>;
  closeStaleVisits(): Promise<number>;
  closeIdleVisits(): Promise<number>;

  // Members
  listMembers(): Promise<DbAdminMember[]>;
  saveMember(member: MemberInput): Promise<boolean>;
  updateMember(id: string, patch: MemberUpdateInput): Promise<MemberUpdateResult>;
  deleteMember(id: string): Promise<boolean>;
  // GDPR erasure: the member, their plans, and any leads sharing their email.
  eraseMember(id: string): Promise<boolean>;
  exportMember(id: string): Promise<MemberExport>;
  getMemberAccess(id: string): Promise<MemberAccess | null>;
  authenticateMember(identifier: string, pin: string): Promise<MemberSession | null>;
  getMemberById(memberId: string): Promise<MemberSession | null>;

  // Server-side member sessions (revocation, idle/absolute expiry)
  createMemberSession(input: MemberSessionInput): Promise<boolean>;
  getMemberSession(sessionIdHash: string): Promise<DbMemberSession | null>;
  touchMemberSession(sessionIdHash: string, lastSeenAt: number): Promise<boolean>;
  revokeMemberSession(sessionIdHash: string, memberId: string, revokedAt: number): Promise<boolean>;
  revokeAllMemberSessions(
    memberId: string,
    revokedAt: number,
    exceptSessionIdHash?: string
  ): Promise<number>;
  listMemberSessions(
    memberId: string,
    activeSince: number,
    now: number
  ): Promise<DbMemberSession[]>;
  listMemberSessionHistory(memberId: string, limit?: number): Promise<DbMemberSession[]>;
  enforceMemberSessionLimit(memberId: string, limit: number, now: number): Promise<number>;
  purgeMemberSessions(now: number): Promise<number>;
  purgeStaffSessions(now: number): Promise<number>;

  // Member exercise logs
  listExerciseLogs(memberId: string, limit?: number): Promise<ExerciseLogRow[]>;
  saveExerciseLog(memberId: string, input: ExerciseLogInput): Promise<ExerciseLogRow | null>;

  // In-app member notifications
  ensureMemberNotification(memberId: string, input: MemberNotificationInput): Promise<boolean>;
  listMemberNotifications(memberId: string, limit?: number): Promise<MemberNotification[]>;
  getUnreadNotificationCount(memberId: string): Promise<number>;
  markMemberNotificationRead(memberId: string, notificationId: string): Promise<boolean>;
  markAllMemberNotificationsRead(memberId: string): Promise<number>;

  // Profile pictures.
  //
  // The bytes are already normalised when they arrive here — resizing happens in
  // `src/lib/images.ts` before this is called, so the repository stores what it is
  // given and never decodes an image itself. Keeping the transform out of the data
  // layer is what lets `getMemberAvatarMeta` be cheap: it never touches a blob.
  setMemberAvatar(input: MemberAvatarInput): Promise<boolean>;
  /** The stored bytes, for serving the picture itself. */
  getMemberAvatar(memberId: string): Promise<DbMemberAvatar | null>;
  /** Dimensions and size only — safe to call while listing members. */
  getMemberAvatarMeta(memberId: string): Promise<MemberAvatarMeta | null>;
  deleteMemberAvatar(memberId: string): Promise<boolean>;

  // Server-side staff/admin/trainer sessions.
  //
  // These used to live in `db/staffSessions.ts` and reach around the seam by
  // opening a SQLite handle directly. They belong here: a session is checked on
  // every admin request, and a cookie that survives a logout is exactly the kind
  // of defect the isolation work exists to prevent.
  createStaffSession(input: StaffSessionInput): Promise<boolean>;
  getStaffSessionRow(id: string): Promise<DbStaffSession | null>;
  revokeStaffSession(id: string, revokedAt: number): Promise<boolean>;
  revokeAllStaffSessions(actorKey: string, revokedAt: number): Promise<number>;

  // Staff accounts (admins/trainers)
  listStaff(): Promise<StaffAccount[]>;
  getStaffById(id: string): Promise<DbStaffAccount | null>;
  getStaffByEmail(email: string): Promise<DbStaffAccount | null>;
  createStaff(input: StaffInput): Promise<StaffAccount | null>;
  updateStaff(id: string, patch: StaffUpdate): Promise<StaffAccount | null>;
  deleteStaff(id: string): Promise<boolean>;
  touchStaffLogin(id: string): Promise<void>;

  // Audit log
  logAudit(input: AuditInput): Promise<boolean>;
  listAudit(filters?: AuditFilters): Promise<AuditPage>;
  anonymizeStaffAudit(staffId: string): Promise<number>;
  purgeAudit(days?: number): Promise<number>;

  // Workout plans
  saveWorkoutPlan(memberId: string, plan: GeneratedWorkoutPlan): Promise<boolean>;

  // Leads
  listLeads(): Promise<DbLeadInquiry[]>;
  saveLead(lead: LeadInput): Promise<boolean>;
  updateLeadStatus(id: string, status: LeadStatus): Promise<boolean>;
  deleteLead(id: string): Promise<boolean>;
  purgeExpiredLeads(months?: number): Promise<number>;
}
