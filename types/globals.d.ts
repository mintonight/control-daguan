// Vendor scripts stay classic scripts; the FSRS adapter uses the installed package's real API types.
declare global {
  var FSRS: typeof import('ts-fsrs');
  var idbKeyval: {
    createStore(dbName: string, storeName: string): unknown;
    get(key: string, store?: unknown): Promise<unknown>;
    set(key: string, value: unknown, store?: unknown): Promise<void>;
    del(key: string, store?: unknown): Promise<void>;
    keys(store?: unknown): Promise<unknown[]>;
  };
}
export {};
