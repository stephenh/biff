import type { Database } from "bun:sqlite";
import type { ReviewSymbol } from "../../shared/symbols";
import type { ReviewId } from "../../shared/reviews/reviews";

/** One file's index: the review, the comparison it belongs to, both paths and the indexer's version. */
export interface SymbolIndexKey {
  reviewId: ReviewId;
  /** The whole comparison, or the file's own old and new text when `SymbolSource.fileRevision` names it. */
  revision: string;
  path: string;
  oldPath: string;
  indexerVersion: string;
}

/** The declarations saved for one file's index, or undefined when it hasn't been indexed. */
export function querySymbolIndex(db: Database, key: SymbolIndexKey): ReviewSymbol[] | undefined {
  const row = db
    .query<{ symbols_json: string }, [string, string, string, string, string]>(
      `SELECT symbols_json FROM symbol_indexes
      WHERE review_id=? AND revision=? AND path=? AND old_path=? AND indexer_version=?`,
    )
    .get(key.reviewId, key.revision, key.path, key.oldPath, key.indexerVersion);
  return row ? (JSON.parse(row.symbols_json) as ReviewSymbol[]) : undefined;
}

/** Save one file's declarations, replacing an earlier index of the same file. */
export function upsertSymbolIndex(
  db: Database,
  key: SymbolIndexKey,
  symbols: ReviewSymbol[],
): void {
  db.query(`INSERT INTO symbol_indexes (review_id,revision,path,old_path,indexer_version,symbols_json)
    VALUES (?,?,?,?,?,?) ON CONFLICT(review_id,revision,path,old_path,indexer_version)
    DO UPDATE SET symbols_json=excluded.symbols_json`).run(
    key.reviewId,
    key.revision,
    key.path,
    key.oldPath,
    key.indexerVersion,
    JSON.stringify(symbols),
  );
}
