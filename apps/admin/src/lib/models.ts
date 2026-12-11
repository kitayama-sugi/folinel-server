export type Role = "user" | "admin" | "super_admin"
export const roleNames: Record<Role, string> = {
  user: "普通用户",
  admin: "管理员",
  super_admin: "超级管理员",
}
export type User = {
  id: string
  email: string
  role: Role
  emailVerified: boolean
  banned: boolean
}
export type UserDetail = User & {
  name: string
  image: string | null
  createdAt: string
  updatedAt: string
  banReason: string | null
  banExpires: string | null
}
export type UserPage = {
  users: User[]
  total: number
  limit: number
  offset: number
}
export type Session = {
  id: string
  createdAt: string
  expiresAt: string
  isCurrent: boolean
  ipAddress: string | null
  userAgent: string | null
}
export type Plan = "pro" | "pro_plus"
export const planNames: Record<Plan, string> = {
  pro: "Pro",
  pro_plus: "Pro+",
}
export type Memberships = {
  userId: string
  memberships: { plan: Plan; active: boolean; expiresAt: string | null }[]
}
export type Code = {
  id: string
  batchId: string
  codeSuffix: string
  plan: Plan
  durationDays: number
  expiresAt: string | null
  createdAt: string
  createdByUserId: string
  disabledAt: string | null
  disableReason: string | null
  redeemedAt: string | null
  redeemedByUserId: string | null
  status: "available" | "expired" | "disabled" | "redeemed"
}
export const codeStatusNames: Record<Code["status"], string> = {
  available: "可兑换",
  expired: "已过期",
  disabled: "已停用",
  redeemed: "已兑换",
}
export type CodePage = {
  codes: Code[]
  total: number
  limit: number
  offset: number
}
export type CreatedCodes = {
  batchId: string
  codes: { id: string; code: string }[]
}
export type AuditPage = {
  events: {
    id: string
    actorUserId: string
    eventType: string
    target: string
    outcome: string
    createdAt: string
  }[]
  limit: number
  nextCursor: string | null
}
