ALTER TABLE items ADD COLUMN completion_version TEXT NOT NULL DEFAULT '';

CREATE TABLE item_completion_operations (
  id TEXT PRIMARY KEY,
  item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE
) STRICT;

CREATE INDEX item_completion_operations_item_idx ON item_completion_operations(item_id);
