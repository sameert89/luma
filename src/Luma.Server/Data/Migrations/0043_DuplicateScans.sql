CREATE TABLE DuplicateScans (
    Id INTEGER PRIMARY KEY,
    LibraryId INTEGER NOT NULL REFERENCES Libraries(Id) ON DELETE CASCADE,
    State TEXT NOT NULL DEFAULT 'queued',
    CreatedAt TEXT NOT NULL,
    Processed INTEGER NOT NULL DEFAULT 0,
    Skipped INTEGER NOT NULL DEFAULT 0,
    QueueDismissed INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IX_DuplicateScans_Active ON DuplicateScans(LibraryId) WHERE State IN ('queued','running');
CREATE INDEX IX_DuplicateScans_Latest ON DuplicateScans(LibraryId,Id DESC);
CREATE INDEX IX_DuplicateScans_Queue ON DuplicateScans(QueueDismissed,Id DESC);
CREATE INDEX IX_DuplicateScans_Pending ON DuplicateScans(Id) WHERE State='queued';
