import { afterEach, expect, it, vi } from "vitest";
import { GeometryRepository } from "./geometryRepository";
import { openRepository, resetDatabase } from "./storageRecovery";
import type { DuckDBContext } from "./createDuckDB";

afterEach(() => {
  vi.restoreAllMocks();
});

it.each(["opend", "opened"])("retries a write mode failure (%s) once with a fresh memory DB", async (word) => {
  const close = vi.fn().mockResolvedValue(undefined);
  const terminate = vi.fn().mockResolvedValue(undefined);
  const context = { connection: { close }, db: { terminate } } as unknown as DuckDBContext;
  const open = vi.fn().mockResolvedValue(context);
  vi.spyOn(GeometryRepository.prototype, "initialize")
    .mockRejectedValueOnce(
      new Error("TransactionContext Error: Failed to commit: File is not " + word + " in write mode")
    )
    .mockResolvedValueOnce({});
  await openRepository(open);
  expect(open.mock.calls).toEqual([[true], [false]]);
  expect(close).toHaveBeenCalledOnce();
  expect(terminate.mock.invocationCallOrder[0]).toBeLessThan(open.mock.invocationCallOrder[1]);
});

it("keeps unrelated startup failures visible", async () => {
  const open = vi.fn().mockRejectedValue(new Error("Unsupported schema"));
  await expect(openRepository(open)).rejects.toThrow("Unsupported schema");
  expect(open).toHaveBeenCalledOnce();
});

it("only removes this app's DB and log, tolerating missing files", async () => {
  const removeEntry = vi.fn().mockRejectedValueOnce(new DOMException("missing", "NotFoundError"));
  await resetDatabase(Promise.resolve({ removeEntry } as unknown as FileSystemDirectoryHandle));
  expect(removeEntry.mock.calls).toEqual([["vite-react-three.duckdb"], ["vite-react-three.duckdb.wal"]]);
});
