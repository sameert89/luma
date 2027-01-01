CREATE TABLE TranscodeJobs (
    Id TEXT PRIMARY KEY,
    BatchId TEXT NOT NULL,
    MediaId INTEGER NOT NULL,
    LibraryId INTEGER NOT NULL,
    FileName TEXT NOT NULL,
    SourceJson TEXT NOT NULL,
    OptionsJson TEXT NOT NULL,
    OutputMode TEXT NOT NULL,
    Target TEXT NOT NULL,
    SourceBytes INTEGER NOT NULL,
    EstimatedBytes INTEGER,
    OutputBytes INTEGER,
    OutputMediaId INTEGER,
    FileOperationId TEXT REFERENCES FileOperations(Id),
    State TEXT NOT NULL DEFAULT 'queued',
    Stage TEXT NOT NULL DEFAULT 'queued',
    Encoder TEXT,
    Percent REAL,
    Fps REAL,
    Speed REAL,
    BytesWritten INTEGER,
    EtaSeconds INTEGER,
    FailureCode TEXT,
    CreatedAt TEXT NOT NULL,
    FinishedAt TEXT,
    Priority INTEGER NOT NULL DEFAULT 0,
    QueueDismissed INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IX_TranscodeJobs_Queue ON TranscodeJobs(State, Priority DESC, CreatedAt, Id);
CREATE INDEX IX_TranscodeJobs_Batch ON TranscodeJobs(BatchId, Id);
CREATE UNIQUE INDEX IX_TranscodeJobs_ActiveSource ON TranscodeJobs(MediaId)
WHERE State IN ('queued','running','cancelling','publishing');
CREATE INDEX IX_TranscodeJobs_History ON TranscodeJobs(QueueDismissed, CreatedAt DESC);
