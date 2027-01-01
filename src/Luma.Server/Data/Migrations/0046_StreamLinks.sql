CREATE TABLE StreamLinks (
    TokenHash TEXT PRIMARY KEY,
    MediaId INTEGER NOT NULL REFERENCES Media(Id) ON DELETE CASCADE,
    LibraryId INTEGER NOT NULL,
    RelativePath TEXT NOT NULL,
    SourceRevision INTEGER NOT NULL,
    SizeBytes INTEGER NOT NULL,
    ModifiedTicks INTEGER NOT NULL,
    ExpiresAt INTEGER NOT NULL
);
CREATE INDEX IX_StreamLinks_Expiry ON StreamLinks(ExpiresAt);
CREATE INDEX IX_StreamLinks_Media ON StreamLinks(MediaId);
CREATE TRIGGER StreamLinks_InvalidateMedia AFTER UPDATE OF LibraryId, RelativePath, SourceRevision, SizeBytes, ModifiedTicks, Availability ON Media
WHEN OLD.LibraryId<>NEW.LibraryId OR OLD.RelativePath<>NEW.RelativePath OR OLD.SourceRevision<>NEW.SourceRevision
    OR OLD.SizeBytes<>NEW.SizeBytes OR OLD.ModifiedTicks<>NEW.ModifiedTicks OR NEW.Availability<>'present'
BEGIN
    DELETE FROM StreamLinks WHERE MediaId=NEW.Id;
END;
CREATE TRIGGER StreamLinks_InvalidateLibrary AFTER UPDATE OF Enabled, Path ON Libraries
WHEN NEW.Enabled=0 OR OLD.Path<>NEW.Path
BEGIN
    DELETE FROM StreamLinks WHERE MediaId IN (SELECT Id FROM Media WHERE LibraryId=NEW.Id);
END;
