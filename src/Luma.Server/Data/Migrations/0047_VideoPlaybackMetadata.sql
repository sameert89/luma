ALTER TABLE Media ADD COLUMN VideoPlaybackJson TEXT;
ALTER TABLE Media ADD COLUMN VideoProbeRevision INTEGER;
CREATE INDEX IX_Media_VideoProbePending ON Media(Id)
WHERE MediaType='video' AND ProcessingStatus='ready' AND Availability='present' AND VideoProbeRevision IS NULL;
CREATE TRIGGER Media_InvalidateVideoProbe AFTER UPDATE OF SourceRevision ON Media
WHEN OLD.SourceRevision<>NEW.SourceRevision
BEGIN
    UPDATE Media SET VideoPlaybackJson=NULL, VideoProbeRevision=NULL WHERE Id=NEW.Id;
END;
