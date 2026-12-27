// The mobile session token: a 30-day HS256 JWT signed with AUTH_SECRET,
// shared by every mobile sign-in route (email/password, Apple, Google) so
// api-auth.ts verifies them all the same way.
import { SignJWT } from 'jose';

export interface MobileTokenUser {
  id: string;
  name: string | null;
  email: string;
  image?: string | null;
}

export async function issueMobileToken(user: MobileTokenUser): Promise<string> {
  const secret = new TextEncoder().encode(process.env.AUTH_SECRET);
  return new SignJWT({ name: user.name, email: user.email })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(user.id)
    .setIssuedAt()
    .setExpirationTime('30d')
    .sign(secret);
}

export function mobileAuthResponse(user: MobileTokenUser, token: string) {
  return {
    token,
    user: { id: user.id, name: user.name, email: user.email, image: user.image ?? null },
  };
}
