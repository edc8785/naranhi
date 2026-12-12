CREATE TABLE shared_rooms (id INTEGER PRIMARY KEY CHECK (id = 1), revision INTEGER NOT NULL, rooms TEXT NOT NULL);
--> statement-breakpoint
INSERT INTO shared_rooms (id, revision, rooms) VALUES (1, 0, '[]');
