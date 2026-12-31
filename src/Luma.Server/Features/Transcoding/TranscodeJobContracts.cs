using System.Text.Json.Serialization;

namespace Luma.Server.Features.Transcoding;

public sealed record TranscodeJobRequest(TranscodeOptions Options, string OutputMode = "copy", long[]? MediaIds = null,
    long? FolderId = null, bool Recursive = false, string Suffix = ".transcoded", bool ConfirmReplace = false);
public sealed record TranscodePreviewItem(long MediaId, string FileName, long SourceBytes, long? EstimatedBytes, string? Target, string? FailureCode);
public sealed record TranscodePreview(int Selected, int Eligible, long SourceBytes, long? EstimatedBytes, IReadOnlyList<TranscodePreviewItem> Items);
public sealed record TranscodeBatchAccepted(string BatchId, int Queued, int Skipped);
public sealed class TranscodeJob
{
    public string Id { get; set; } = "";
    public string BatchId { get; set; } = "";
    public long MediaId { get; set; }
    public long LibraryId { get; set; }
    public string FileName { get; set; } = "";
    [JsonIgnore] public string SourceJson { get; set; } = "";
    [JsonIgnore] public string OptionsJson { get; set; } = "";
    public string OutputMode { get; set; } = "";
    public string Target { get; set; } = "";
    public long SourceBytes { get; set; }
    public long? EstimatedBytes { get; set; }
    public long? OutputBytes { get; set; }
    public long? OutputMediaId { get; set; }
    public string? FileOperationId { get; set; }
    public string State { get; set; } = "queued";
    public string Stage { get; set; } = "queued";
    public string? Encoder { get; set; }
    public double? Percent { get; set; }
    public double? Fps { get; set; }
    public double? Speed { get; set; }
    public long? BytesWritten { get; set; }
    public long? EtaSeconds { get; set; }
    public string? FailureCode { get; set; }
    public string CreatedAt { get; set; } = "";
    public string? FinishedAt { get; set; }
}
