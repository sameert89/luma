-- Retry only current failed video probes affected by the old extension-based MP4 reader.
UPDATE Media SET ProcessingStatus='pending'
WHERE ProcessingStatus='failed' AND MediaType='video' AND Availability='present'
  AND lower(Extension) IN ('.mp4','.m4v','.mov')
  AND EXISTS (SELECT 1 FROM ProcessingJobs j JOIN Scans s ON s.Id=j.ScanId
    WHERE j.MediaId=Media.Id AND j.SourceRevision=Media.SourceRevision AND j.State='failed'
      AND j.FailureCode='invalid_media' AND s.State IN ('running','completed'));
UPDATE ProcessingJobs SET State='pending',Attempts=0,FailureCode=NULL,NextAttemptAt='2000-01-01T00:00:00.0000000+00:00'
WHERE State='failed' AND MediaType='video' AND FailureCode='invalid_media'
  AND EXISTS (SELECT 1 FROM Media m JOIN Scans s ON s.Id=ProcessingJobs.ScanId
    WHERE m.Id=ProcessingJobs.MediaId AND m.SourceRevision=ProcessingJobs.SourceRevision
      AND m.ProcessingStatus='pending' AND lower(m.Extension) IN ('.mp4','.m4v','.mov')
      AND m.Availability='present' AND s.State IN ('running','completed'));
