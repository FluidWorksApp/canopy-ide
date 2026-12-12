// Who the person at this computer is, for records that can name an owner
// (layer claims, approvals, spend). This build has no accounts, so the answer
// is always "nobody signed in" and callers use what they know locally.
export interface TeamIdentity {
  id: string;
  name: string;
  email: string;
}

export const teamIdentity = (): Promise<TeamIdentity | null> => Promise.resolve(null);
export const peekTeamIdentity = (): TeamIdentity | null => null;
export const subscribeTeamIdentity = (_cb: () => void): (() => void) => () => {};

/** Whether `ownerId` (or, for records with no id, `ownerName`) is `me`. */
export function isMe(me: TeamIdentity | null, owner: { id?: string | null; name?: string | null }): boolean {
  if (!me) return false;
  if (owner.id) return owner.id === me.id;
  const name = owner.name?.trim().toLowerCase();
  return !!name && (name === me.name.trim().toLowerCase() || name === me.email.trim().toLowerCase());
}
