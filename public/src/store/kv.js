// @ts-check
/* IndexedDB 键值存储（idb-keyval）：数据库 control-daguan / 表 kv；键 rec（学习记录）、gist（同步设置）、offline-pack（离线订阅）、offline-details（题目详情备份）。 */
import { track } from '../core/activity.js';
const idb = globalThis.idbKeyval;
const db = idb.createStore('control-daguan', 'kv');
export const kv = {
  /** @param {string} k @returns {Promise<any>} */
  get: k => idb.get(k, db),
  /** @param {string} k @param {unknown} v @returns {Promise<void>} */
  set: (k, v) => track(idb.set(k, v, db), 'indexeddb-write'),
  /** @param {string} k @returns {Promise<void>} */
  del: k => track(idb.del(k, db), 'indexeddb-delete'),
  /** @returns {Promise<unknown[]>} */
  keys: () => idb.keys(db),
};
