/** Keeps documents in the browser, so that they open and can be edited without a network. */

export interface StoredDocument {
  id: string;
  /** The first line of the text. */
  title: string;
  /** When it was last open here, as a timestamp. */
  opened: number;
}

interface UpdateRow {
  document: string;
  update: Uint8Array;
}

const done = <T>(request: IDBRequest<T>): Promise<T> =>
  new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error as Error);
  });

const finished = (transaction: IDBTransaction): Promise<void> =>
  new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error ?? new Error("the write was aborted"));
  });

export class Store {
  private readonly db: IDBDatabase;

  private constructor(db: IDBDatabase) {
    this.db = db;
  }

  static async open(): Promise<Store> {
    const request = indexedDB.open("tandem", 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore("documents", { keyPath: "id" });
      const updates = request.result.createObjectStore("updates", { autoIncrement: true });
      updates.createIndex("document", "document");
    };
    const db = await done(request);
    // Let a newer version of the page in another tab upgrade the database.
    db.onversionchange = () => db.close();
    return new Store(db);
  }

  /** All updates of a document in the order in which they were added, and the last key. */
  async load(id: string): Promise<{ updates: Uint8Array[]; last: IDBValidKey | null }> {
    const index = this.db.transaction("updates").objectStore("updates").index("document");
    const [rows, keys] = await Promise.all([
      done(index.getAll(id) as IDBRequest<UpdateRow[]>),
      done(index.getAllKeys(id)),
    ]);
    return { updates: rows.map((row) => row.update), last: keys.at(-1) ?? null };
  }

  async append(id: string, update: Uint8Array): Promise<void> {
    const transaction = this.db.transaction("updates", "readwrite");
    transaction.objectStore("updates").add({ document: id, update } satisfies UpdateRow);
    await finished(transaction);
  }

  /** Replaces all updates up to a key by one that contains them all. */
  async compact(id: string, last: IDBValidKey, update: Uint8Array): Promise<void> {
    const transaction = this.db.transaction("updates", "readwrite");
    const updates = transaction.objectStore("updates");
    const keys = updates.index("document").getAllKeys(id);
    keys.onsuccess = () => {
      // Another tab may have added more in the meantime. Those stay.
      for (const key of keys.result) if (indexedDB.cmp(key, last) <= 0) updates.delete(key);
      updates.add({ document: id, update } satisfies UpdateRow);
    };
    await finished(transaction);
  }

  async remember(document: StoredDocument): Promise<void> {
    const transaction = this.db.transaction("documents", "readwrite");
    transaction.objectStore("documents").put(document);
    await finished(transaction);
  }

  /** The documents that were opened here, last one first. */
  async list(): Promise<StoredDocument[]> {
    const all = this.db.transaction("documents").objectStore("documents").getAll() as IDBRequest<StoredDocument[]>;
    return (await done(all)).sort((a, b) => b.opened - a.opened);
  }

  /** Deletes the copy in this browser. The server and other people keep theirs. */
  async forget(id: string): Promise<void> {
    const transaction = this.db.transaction(["documents", "updates"], "readwrite");
    transaction.objectStore("documents").delete(id);
    const updates = transaction.objectStore("updates");
    const keys = updates.index("document").getAllKeys(id);
    keys.onsuccess = () => {
      for (const key of keys.result) updates.delete(key);
    };
    await finished(transaction);
  }
}
