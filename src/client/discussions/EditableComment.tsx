import { useState, type ReactNode } from "react";
import { Markdown } from "../ui/Markdown";
import { ActivityScope } from "../resources/ActivityStatus";
import { backgroundWrite } from "../resources/backgroundWrite";

/** Keep failed edits in the composer; remove a comment only after its save succeeds. */
export function EditableComment(props: {
  scope: string;
  header: ReactNode;
  body: string;
  own: boolean;
  /** Another write to this comment is in flight, such as publishing its thread, so it can't change yet. */
  locked?: boolean;
  onEdit(body: string): Promise<void>;
  onDelete(): Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const [body, setBody] = useState(props.body);
  const [saving, setSaving] = useState(false);
  const busy = saving || Boolean(props.locked);
  const scope = `comment-edit:${props.scope}`;

  /** Server errors leave the original comment and unsaved text available; Activity offers Retry. */
  function save(remove = false) {
    const text = body;
    backgroundWrite({
      id: scope,
      scope,
      label: remove ? "Delete comment" : "Edit comment",
      send: async () => {
        setSaving(true);
        try {
          if (remove) await props.onDelete();
          else await props.onEdit(text);
          setEditing(false);
        } finally {
          setSaving(false);
        }
      },
    });
  }

  return (
    <>
      <div className="comment-author">
        <div className="comment-author-info">{props.header}</div>
        <div className="card-actions comment-edit-actions">
          {editing ? (
            <>
              <button disabled={busy || !body.trim()} onClick={() => save()}>
                Save changes
              </button>
              <button disabled={busy} onClick={() => setEditing(false)}>
                Cancel
              </button>
            </>
          ) : (
            props.own && (
              <>
                <button
                  disabled={busy}
                  onClick={() => {
                    setBody(props.body);
                    setEditing(true);
                  }}
                >
                  Edit
                </button>
                <button disabled={busy} onClick={() => save(true)}>
                  Delete
                </button>
              </>
            )
          )}
        </div>
      </div>
      {editing ? (
        <textarea
          autoFocus
          aria-label="Edit comment"
          value={body}
          disabled={busy}
          onChange={(event) => setBody(event.target.value)}
        />
      ) : (
        <Markdown body={props.body} />
      )}
      <ActivityScope scope={scope} />
    </>
  );
}
