/**
 * The connection to Home Assistant.
 *
 * Served from HA (/local/brewflow/), the page signs in with HA's own login,
 * like any HA frontend, and keeps the tokens in this browser. For local
 * development, set VITE_HA_URL and VITE_HA_TOKEN in frontend/.env.local
 * (never commit it).
 */
import {
  callService,
  createConnection,
  createLongLivedTokenAuth,
  getAuth,
  subscribeEntities,
  type AuthData,
  type Connection,
  type HassEntities,
} from 'home-assistant-js-websocket';

const TOKEN_KEY = 'brewflow-auth';

export async function connect(onEntities: (e: HassEntities) => void): Promise<Connection> {
  const devUrl = import.meta.env.VITE_HA_URL as string | undefined;
  const devToken = import.meta.env.VITE_HA_TOKEN as string | undefined;

  const auth = devUrl && devToken
    ? createLongLivedTokenAuth(devUrl, devToken)
    : await getAuth({
        hassUrl: window.location.origin,
        saveTokens: (data) => localStorage.setItem(TOKEN_KEY, JSON.stringify(data)),
        loadTokens: async () => {
          const raw = localStorage.getItem(TOKEN_KEY);
          return raw ? (JSON.parse(raw) as AuthData) : null;
        },
      });

  // Drop ?auth_callback=1&code=… from the address bar after signing in.
  if (window.location.search.includes('auth_callback')) {
    window.history.replaceState(null, '', window.location.pathname);
  }

  const conn = await createConnection({ auth });
  subscribeEntities(conn, onEntities);
  return conn;
}

export async function call(
  conn: Connection,
  domain: string,
  service: string,
  data?: object,
  returnResponse = false,
): Promise<unknown> {
  const result = (await callService(conn, domain, service, data, undefined, returnResponse)) as
    | { response?: unknown }
    | undefined;
  return returnResponse ? result?.response : result;
}
