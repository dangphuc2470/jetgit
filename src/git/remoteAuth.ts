/** Sign-in state of HTTP remotes: what git's errors mean, and tokens kept only until the window closes. */

export type AuthProblem = 'missing' | 'refused' | 'denied';

/** Why a remote turned git away, or null when the failure is about something else. */
export function authProblem(message: string): AuthProblem | null {
  if (/returned error: 403|HTTP 403|not authorized/i.test(message)) return 'denied';
  if (/Authentication failed|returned error: 401|HTTP 401|Access denied/i.test(message)) return 'refused';
  if (/terminal prompts disabled|could not read (Username|Password)/i.test(message)) return 'missing';
  return null;
}

/** `https://host[:port]` of an HTTP address; null for SSH and local paths. */
export function httpOrigin(url: string): string | null {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.origin : null;
  } catch {
    return null;
  }
}

/** The address without user name and password: what a login belongs to. */
export function loginUrl(url: string): string | null {
  if (!httpOrigin(url)) return null;
  const u = new URL(url);
  u.username = '';
  u.password = '';
  return u.toString();
}

/** The address without a password, safe to show. */
export function withoutPassword(url: string): string {
  if (!httpOrigin(url)) return url;
  const u = new URL(url);
  if (!u.password) return url;
  u.password = '';
  return u.toString();
}

/** By repository folder, then by remote address: one host can serve several git servers. */
const session = new Map<string, Map<string, { user: string; secret: string }>>();

export function keepForSession(cwd: string, url: string, user: string, secret: string): void {
  if (!session.has(cwd)) session.set(cwd, new Map());
  session.get(cwd)!.set(url, { user, secret });
}

export function forgetSession(cwd: string, url: string): void {
  session.get(cwd)?.delete(url);
}

export function sessionUser(cwd: string, url: string): string | undefined {
  return session.get(cwd)?.get(url)?.user;
}

/** Settings that hand the session tokens to git, each only for its own remote. The secrets stay in the environment. */
export function sessionAuth(cwd: string, command: string): { config: string[]; env: NodeJS.ProcessEnv } {
  const config: string[] = [];
  const env: NodeJS.ProcessEnv = {};
  if (!['fetch', 'pull', 'push', 'ls-remote'].includes(command)) return { config, env };
  let i = 0;
  for (const [url, { user, secret }] of session.get(cwd) ?? []) {
    env[`JETGIT_USER_${i}`] = user;
    env[`JETGIT_SECRET_${i}`] = secret;
    config.push(
      '-c', `credential.${url}.helper=`, // this one replaces the saved ones
      '-c', `credential.${url}.helper=!f() { test "$1" = get && echo "username=$JETGIT_USER_${i}" && echo "password=$JETGIT_SECRET_${i}"; }; f`,
    );
    i++;
  }
  return { config, env };
}
