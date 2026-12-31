CREATE INDEX IX_FileOperations_DuplicateFinished ON FileOperations(LibraryId,FinishedAt DESC)
WHERE RetainPath IS NOT NULL AND State NOT IN ('queued','running','reserved','deleting','published','finalizing','needsAttention');
CREATE INDEX IX_StorageHashes_GroupRevision ON StorageHashes(Xxh128,Revision);
DROP INDEX IX_StorageHashes_Group;
CREATE INDEX IX_FileOperations_TaskActive ON FileOperations(CreatedAt DESC)
WHERE QueueDismissed=0 AND State IN ('queued','running','reserved','deleting','published','finalizing','needsAttention');
CREATE INDEX IX_FileOperations_TaskFinished ON FileOperations(CreatedAt DESC)
WHERE QueueDismissed=0 AND State NOT IN ('queued','running','reserved','deleting','published','finalizing','needsAttention');
