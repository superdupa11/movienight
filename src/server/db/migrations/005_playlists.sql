-- Custom playlists for "Play on TV" (docs/PROTOCOL.md §7.4). Global, not
-- room-scoped, like tv_device — a curated list of titles to queue and cast
-- together as one multi-item Plex PlayQueue, independent of any voting room.
CREATE TABLE playlist (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE playlist_item (
  playlist_id TEXT NOT NULL REFERENCES playlist(id) ON DELETE CASCADE,
  movie_id    TEXT NOT NULL REFERENCES movies(id) ON DELETE CASCADE,
  position    INTEGER NOT NULL,
  PRIMARY KEY (playlist_id, movie_id)
);

CREATE INDEX idx_playlist_item_order ON playlist_item (playlist_id, position);
