/**
 * A `reviews.id`: one logical review, which procedures look up once from the alias a request names.
 *
 * Branded so a caller cannot pass an alias such as `owner/name/12` where an ID belongs.
 */
export type ReviewId = string & { readonly reviewId: unique symbol };
/** A review's ID, and the PR and local bookmark it belongs to, if any. */
export interface ReviewIdentity {
  id: string;
  pr?: string;
  local?: { workingCopy: string; bookmark: string };
  closed: boolean;
}
