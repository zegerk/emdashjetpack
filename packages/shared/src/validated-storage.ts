import type { StorageCollection } from "emdash";

export { z } from "zod";

export function validatedStorage<T>(
  collection: StorageCollection | undefined,
  schema: { parse(data: unknown): T },
) {
  if (!collection) {
    throw new Error("The plugin storage collection is unavailable");
  }

  return {
    exists(id: string) {
      return collection.exists(id);
    },
    count(where?: Parameters<StorageCollection["count"]>[0]) {
      return collection.count(where);
    },
    async getMany(ids: Array<string>) {
      return new Map(
        [...(await collection.getMany(ids))].map(([id, data]) => [id, schema.parse(data)]),
      );
    },
    putMany(items: Array<{ id: string; data: T }>) {
      return collection.putMany(items);
    },
    deleteMany(ids: Array<string>) {
      return collection.deleteMany(ids);
    },
    async get(id: string) {
      const data = await collection.get(id);
      return data === null ? null : schema.parse(data);
    },
    async getVersioned(id: string) {
      const row = await collection.getVersioned(id);
      return row ? { ...row, value: schema.parse(row.value) } : null;
    },
    async query(options?: Parameters<StorageCollection["query"]>[0]) {
      const result = await collection.query(options);
      return {
        ...result,
        items: result.items.map((row) => ({ ...row, data: schema.parse(row.data) })),
      };
    },
    put(id: string, data: T) {
      return collection.put(id, data);
    },
    delete(id: string) {
      return collection.delete(id);
    },
    compareAndSet(id: string, revision: string | null, data: T) {
      return collection.compareAndSet(id, revision, data);
    },
    compareAndDelete(id: string, revision: string) {
      return collection.compareAndDelete(id, revision);
    },
  };
}
