import { isDatabaseConfigured } from '../../db/tenantContext.ts';
import { InMemoryDevCatalogStore } from './memoryStore.ts';
import { PostgresCatalogStore } from './postgresStore.ts';
import type { CatalogStore } from './store.ts';

let defaultStore: CatalogStore | null = null;

export function getCatalogStore(): CatalogStore {
  if (!defaultStore) {
    defaultStore = isDatabaseConfigured()
      ? new PostgresCatalogStore()
      : new InMemoryDevCatalogStore();
  }
  return defaultStore;
}

export function createIsolatedMemoryStore(): CatalogStore {
  return new InMemoryDevCatalogStore();
}
