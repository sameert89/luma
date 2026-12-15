-- Keep unsupported entries outside Media. Folder-relative names survive folder moves.
CREATE TABLE StorageOthers (
    Id INTEGER PRIMARY KEY, LibraryId INTEGER NOT NULL, FolderId INTEGER NOT NULL REFERENCES Folders(Id) ON DELETE CASCADE,
    FileName TEXT NOT NULL, NameKey TEXT NOT NULL, SizeBytes INTEGER NOT NULL,
    LastSeenScanId INTEGER NOT NULL, UNIQUE(FolderId,NameKey)
);
CREATE INDEX IX_Others_Size ON StorageOthers(LibraryId,SizeBytes DESC,Id DESC);
CREATE INDEX IX_Storage_Size ON Media(LibraryId,SizeBytes DESC,Id DESC) WHERE Availability='present';
CREATE INDEX IX_Storage_Kind ON Media(LibraryId,MediaType,SizeBytes DESC,Id DESC) WHERE Availability='present';
-- Store direct totals so moving or hiding a subtree never requires rewriting ancestor counters.
CREATE TABLE StorageTotals (
    FolderId INTEGER NOT NULL REFERENCES Folders(Id) ON DELETE CASCADE, Kind TEXT NOT NULL,
    Bytes INTEGER NOT NULL, PRIMARY KEY(FolderId,Kind)
) WITHOUT ROWID;
INSERT INTO StorageTotals SELECT FolderId,MediaType,SUM(SizeBytes) FROM Media
 WHERE Availability='present' GROUP BY FolderId,MediaType;
CREATE TRIGGER StorageMediaAdded AFTER INSERT ON Media WHEN NEW.Availability='present' BEGIN
    INSERT INTO StorageTotals VALUES(NEW.FolderId,NEW.MediaType,NEW.SizeBytes)
    ON CONFLICT DO UPDATE SET Bytes=Bytes+excluded.Bytes;
END;
CREATE TRIGGER StorageMediaRemoved AFTER DELETE ON Media WHEN OLD.Availability='present' BEGIN
    UPDATE StorageTotals SET Bytes=Bytes-OLD.SizeBytes WHERE FolderId=OLD.FolderId AND Kind=OLD.MediaType;
END;
CREATE TRIGGER StorageMediaChanged AFTER UPDATE OF FolderId,MediaType,SizeBytes,Availability ON Media
WHEN NEW.FolderId<>OLD.FolderId OR NEW.MediaType<>OLD.MediaType OR NEW.SizeBytes<>OLD.SizeBytes OR NEW.Availability<>OLD.Availability BEGIN
    UPDATE StorageTotals SET Bytes=Bytes-OLD.SizeBytes WHERE OLD.Availability='present' AND FolderId=OLD.FolderId AND Kind=OLD.MediaType;
    INSERT INTO StorageTotals SELECT NEW.FolderId,NEW.MediaType,NEW.SizeBytes WHERE NEW.Availability='present'
    ON CONFLICT DO UPDATE SET Bytes=Bytes+excluded.Bytes;
END;
CREATE TRIGGER StorageOtherAdded AFTER INSERT ON StorageOthers BEGIN
    INSERT INTO StorageTotals VALUES(NEW.FolderId,'other',NEW.SizeBytes)
    ON CONFLICT DO UPDATE SET Bytes=Bytes+excluded.Bytes;
END;
CREATE TRIGGER StorageOtherRemoved AFTER DELETE ON StorageOthers BEGIN
    UPDATE StorageTotals SET Bytes=Bytes-OLD.SizeBytes WHERE FolderId=OLD.FolderId AND Kind='other';
END;
CREATE TRIGGER StorageOtherChanged AFTER UPDATE OF SizeBytes ON StorageOthers WHEN NEW.SizeBytes<>OLD.SizeBytes BEGIN
    UPDATE StorageTotals SET Bytes=Bytes+NEW.SizeBytes-OLD.SizeBytes WHERE FolderId=NEW.FolderId AND Kind='other';
END;
ALTER TABLE Libraries ADD COLUMN StorageScanned INTEGER NOT NULL DEFAULT 0;
