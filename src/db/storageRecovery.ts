import { createDuckDB, DATABASE_FILE, isWriteModeError, type DuckDBContext } from "./createDuckDB";
import { GeometryRepository } from "./geometryRepository";

export async function openRepository(open = createDuckDB) {
  async function initialize(persistent: boolean) {
    let context: DuckDBContext | undefined;
    try {
      context = await open(persistent);
      const repository = new GeometryRepository(context.connection, context.capabilities);
      const { migrationWarning } = await repository.initialize();
      return { context, repository, migrationWarning };
    } catch (error) {
      if (context) {
        await context.connection.close().catch(() => undefined);
        await context.db.terminate().catch(() => undefined);
      }
      throw error;
    }
  }
  try {
    return await initialize(true);
  } catch (error) {
    if (!isWriteModeError(error)) throw error;
    console.warn("DuckDB storage is not writable. Starting a temporary database.", error);
    return initialize(false);
  }
}

export async function resetDatabase(directory = navigator.storage.getDirectory()) {
  const root = await directory;
  for (const name of [DATABASE_FILE, DATABASE_FILE + ".wal"]) {
    try {
      await root.removeEntry(name);
    } catch (error) {
      if (!(error instanceof DOMException && error.name === "NotFoundError")) throw error;
    }
  }
}
