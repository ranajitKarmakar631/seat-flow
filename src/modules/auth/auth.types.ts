export type UserRole = "CUSTOMER" | "ADMIN";
export interface AuthUser {
  id: string;
  email: string;
  name: string;
  role: UserRole;
}
