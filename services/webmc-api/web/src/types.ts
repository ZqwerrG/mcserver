export interface Account { id: string; username: string; name: string; isAdmin: boolean }
export interface BrowserSession { account: Account | null; csrfToken: string }
export interface Settings { siteName: string; registrationEnabled: boolean }
export interface UserRow extends Pick<Account, 'id' | 'username'> {
  active: boolean;
  administrator: boolean;
  createdAt: string;
}
export interface Overview { settings: Settings; accounts: UserRow[]; totalAccounts: number; truncated: boolean }
export interface Session { id: string; current: boolean; createdAt: number; expiresAt: number }
export interface Save { id: string; name: string; bytes: number; sha256: string; createdAt: number }
export interface Saves { saves: Save[]; maxUploadBytes: number; quotaBytes: number }
export interface Capabilities extends Settings { cloudSaves: boolean }