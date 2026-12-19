import type { ReactElement } from "react";
import type { LineThread } from "./lineComments";

/** Use the reader's GitHub initial when available, even when the tooltip says "You". */
export function CommentAuthor(props: { comment: LineThread["comments"][number] }): ReactElement {
  const name = props.comment.user.login;
  const login = props.comment.avatarLogin ?? name;
  return (
    <span className="comment-avatar" role="img" title={name} aria-label={name}>
      {login[0]?.toUpperCase()}
    </span>
  );
}
