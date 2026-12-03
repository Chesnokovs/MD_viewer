using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;
using Markdig;
using Markdig.Extensions.Footnotes;
using Markdig.Extensions.Yaml;
using Markdig.Renderers.Html;
using Markdig.Syntax;

namespace MdViewer;

/// <summary>Where one top-level block sits in the Markdown source; <see cref="End"/> is exclusive.</summary>
internal readonly record struct BlockSpan(int Start, int End);

/// <summary>
/// A rendered document. Every block the page may edit carries a data-md-block attribute
/// whose value indexes <see cref="Blocks"/>, so a save can rewrite only the blocks that
/// changed and leave every other byte of the file alone.
/// </summary>
internal sealed record RenderedDocument(string Html, IReadOnlyList<BlockSpan> Blocks, IReadOnlyList<string> FootnoteLabels);

/// <summary>A text file as read from disk, with what is needed to write it back the same way.</summary>
internal sealed record TextFile(string Text, Encoding Encoding, bool HasBom, string NewLine);

/// <summary>Converts Markdown text to the HTML fragment shown in the viewer.</summary>
internal static class MarkdownRenderer
{
    public const string BlockAttribute = "data-md-block";

    private static readonly MarkdownPipeline Pipeline = new MarkdownPipelineBuilder()
        .UseAdvancedExtensions()   // tables, footnotes, task lists, auto ids, ...
        .UseEmojiAndSmiley()
        .UseYamlFrontMatter()      // hide front matter instead of printing it
        .UsePreciseSourceLocation()
        .Build();

    public static string ToHtml(string markdown) => Render(markdown).Html;

    public static RenderedDocument Render(string markdown)
    {
        var document = Markdown.Parse(markdown, Pipeline);
        var blocks = new List<BlockSpan>();
        var footnotes = new List<string>();

        foreach (var block in document)
        {
            if (block is FootnoteGroup group)
            {
                // The page shows footnote references by number; the labels let an edited
                // paragraph write "[^label]" back instead of a number that matches nothing.
                foreach (var note in group.OfType<Footnote>().OrderBy(n => n.Order))
                    // Markdig keeps the caret of "[^label]" in the label itself.
                    footnotes.Add(note.Label?.TrimStart('^') is { Length: > 0 } label
                        ? label
                        : note.Order.ToString(CultureInfo.InvariantCulture));
                continue;
            }

            // Front matter and link definitions render nothing, and a raw HTML block is
            // written out without attributes; all of them simply stay as they are.
            if (block is YamlFrontMatterBlock or HtmlBlock or LinkReferenceDefinitionGroup or BlankLineBlock) continue;

            var span = TrimSpan(markdown, block.Span.Start, block.Span.End + 1);
            if (span is null) continue;

            block.GetAttributes().AddProperty(BlockAttribute, blocks.Count.ToString(CultureInfo.InvariantCulture));
            blocks.Add(span.Value);
        }

        return new RenderedDocument(document.ToHtml(Pipeline), blocks, footnotes);
    }

    /// <summary>Drops the line breaks a block's span may carry at its end, so it covers the block alone.</summary>
    private static BlockSpan? TrimSpan(string source, int start, int end)
    {
        if (start < 0 || end > source.Length || end <= start) return null;
        while (end > start && (source[end - 1] == '\n' || source[end - 1] == '\r')) end--;
        return end > start ? new BlockSpan(start, end) : null;
    }

    /// <summary>Reads a text file, honouring a BOM and falling back to UTF-8, then the legacy code page.</summary>
    public static TextFile ReadFile(string path)
    {
        // Share the file so editors can keep it open while we read.
        using var stream = new FileStream(path, FileMode.Open, FileAccess.Read,
            FileShare.ReadWrite | FileShare.Delete);
        using var buffer = new MemoryStream();
        stream.CopyTo(buffer);
        return ReadText(buffer.ToArray());
    }

    private static readonly UTF8Encoding StrictUtf8 = new(encoderShouldEmitUTF8Identifier: false,
        throwOnInvalidBytes: true);

    private static readonly Lazy<Encoding> SystemAnsi = new(() =>
    {
        // The legacy code pages are not registered by default on .NET Core.
        Encoding.RegisterProvider(CodePagesEncodingProvider.Instance);
        try
        {
            // The code page old editors wrote in is the one Windows uses for non-Unicode
            // programs (the "system locale"), which need not match the display language.
            return Encoding.GetEncoding((int)GetACP());
        }
        catch (Exception)
        {
            return Encoding.Latin1;
        }
    });

    [DllImport("kernel32.dll")]
    private static extern uint GetACP();

    internal static string Decode(byte[] bytes) => ReadText(bytes).Text;

    /// <summary>
    /// A byte order mark wins. Without one the file is read as UTF-8, which is what nearly
    /// every Markdown file is; only if that fails outright is it read in the system's
    /// legacy code page, so a document saved by an old editor in, say, Windows-1251 still
    /// shows its letters instead of replacement characters.
    /// </summary>
    internal static TextFile ReadText(byte[] bytes)
    {
        string text;
        Encoding encoding;
        var bom = false;

        if (bytes.Length >= 3 && bytes[0] == 0xEF && bytes[1] == 0xBB && bytes[2] == 0xBF)
        {
            encoding = new UTF8Encoding(true);
            text = encoding.GetString(bytes, 3, bytes.Length - 3);
            bom = true;
        }
        else if (bytes.Length >= 2 && bytes[0] == 0xFF && bytes[1] == 0xFE)
        {
            encoding = Encoding.Unicode;
            text = encoding.GetString(bytes, 2, bytes.Length - 2);
            bom = true;
        }
        else if (bytes.Length >= 2 && bytes[0] == 0xFE && bytes[1] == 0xFF)
        {
            encoding = Encoding.BigEndianUnicode;
            text = encoding.GetString(bytes, 2, bytes.Length - 2);
            bom = true;
        }
        else
        {
            try
            {
                text = StrictUtf8.GetString(bytes);
                encoding = new UTF8Encoding(false);
            }
            catch (DecoderFallbackException)
            {
                encoding = SystemAnsi.Value;
                text = encoding.GetString(bytes);
            }
        }

        return new TextFile(text, encoding, bom, DetectNewLine(text));
    }

    /// <summary>The line ending most of the file uses, so edited lines match their neighbours.</summary>
    private static string DetectNewLine(string text)
    {
        var crlf = 0;
        var lf = 0;
        for (var i = 0; i < text.Length; i++)
        {
            if (text[i] != '\n') continue;
            if (i > 0 && text[i - 1] == '\r') crlf++;
            else lf++;
        }
        return crlf > lf ? "\r\n" : "\n";
    }
}
