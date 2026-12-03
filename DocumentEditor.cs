using System.Text;

namespace MdViewer;

/// <summary>One entry of a save, in document order: a block kept as it was, or new Markdown.</summary>
internal abstract record SaveItem
{
    public sealed record Keep(int Block) : SaveItem;
    /// <summary>New Markdown; <paramref name="From"/> is the original block it was edited from, if any.</summary>
    public sealed record Insert(string Markdown, int? From = null) : SaveItem;
}

/// <summary>
/// Writes an edited document back into its Markdown source. The page reports which of the
/// original blocks are still there untouched and supplies Markdown only for what changed,
/// so everything else in the file (the author's own spacing and markup style, front
/// matter, link and abbreviation definitions, raw HTML) survives byte for byte.
/// </summary>
internal static class DocumentEditor
{
    public static string Apply(string source, IReadOnlyList<BlockSpan> blocks, IReadOnlyList<SaveItem> items, string newLine)
    {
        var edits = new List<(int Start, int End, string Text)>();
        var pending = new List<(string Text, int? From)>();
        var last = -1;

        void Flush(int nextKept)
        {
            var deleted = Enumerable.Range(last + 1, nextKept - last - 1).ToList();
            var parts = pending.ToList();
            pending.Clear();

            if (deleted.Count > 0)
            {
                // Each piece of new text takes the place of the block it was edited from;
                // text typed fresh goes with the piece before it (or else the one after).
                // Blocks left without text are removed one by one, so anything between
                // them that the page never showed (definitions, raw HTML) stays put.
                var anchors = new int?[parts.Count];
                for (var i = 0; i < parts.Count; i++)
                    anchors[i] = parts[i].From is { } from && deleted.Contains(from) ? from : null;
                for (var i = 1; i < parts.Count; i++)
                    anchors[i] ??= anchors[i - 1];
                for (var i = parts.Count - 2; i >= 0; i--)
                    anchors[i] ??= anchors[i + 1];

                foreach (var block in deleted)
                {
                    var anchor = block;
                    var text = string.Join("\n\n", parts
                        .Where((_, i) => (anchors[i] ?? deleted[0]) == anchor)
                        .Select(p => p.Text));
                    var span = blocks[block];
                    edits.Add(text.Length > 0 ? (span.Start, span.End, text) : RemoveBlock(source, span));
                }
            }
            else if (parts.Count > 0)
            {
                var text = string.Join("\n\n", parts.Select(p => p.Text));
                if (nextKept < blocks.Count)
                    edits.Add((blocks[nextKept].Start, blocks[nextKept].Start, text + "\n\n"));
                else if (last >= 0)
                    edits.Add((blocks[last].End, blocks[last].End, "\n\n" + text));
                else
                    edits.Add(AppendToEnd(source, text));
            }
        }

        foreach (var item in items)
        {
            switch (item)
            {
                case SaveItem.Keep keep:
                    if (keep.Block <= last || keep.Block >= blocks.Count)
                        throw new ArgumentException("Kept blocks must be in range and in document order.");
                    Flush(keep.Block);
                    last = keep.Block;
                    break;
                case SaveItem.Insert insert:
                    var markdown = insert.Markdown.Replace("\r\n", "\n").Trim('\n');
                    if (markdown.Trim().Length > 0) pending.Add((markdown, insert.From));
                    break;
            }
        }
        Flush(blocks.Count);

        var result = new StringBuilder(source);
        foreach (var (start, end, text) in edits.OrderByDescending(e => e.Start).ThenByDescending(e => e.End))
        {
            result.Remove(start, end - start);
            result.Insert(start, newLine == "\n" ? text : text.Replace("\n", newLine));
        }
        return result.ToString();
    }

    /// <summary>Removes a block together with the blank lines that separated it from what follows.</summary>
    private static (int, int, string) RemoveBlock(string source, BlockSpan span)
    {
        var end = span.End;
        while (end < source.Length && (source[end] == '\r' || source[end] == '\n')) end++;
        if (end < source.Length) return (span.Start, end, string.Empty);

        // The last block: take the line breaks before it instead, keeping one final newline.
        var start = span.Start;
        while (start > 0 && (source[start - 1] == '\r' || source[start - 1] == '\n')) start--;
        return (start, span.End, string.Empty);
    }

    /// <summary>Puts text after everything else, for a document whose every block was removed.</summary>
    private static (int, int, string) AppendToEnd(string source, string text)
    {
        var end = source.Length;
        while (end > 0 && (source[end - 1] == '\r' || source[end - 1] == '\n')) end--;
        var prefix = end == 0 ? string.Empty : "\n\n";
        return (end, end, prefix + text + "\n");
    }

    /// <summary>Encodes text the way the file was stored. Characters its legacy code page cannot hold switch it to UTF-8.</summary>
    public static byte[] Encode(string text, TextFile original)
    {
        var encoding = original.Encoding;
        byte[] body;
        try
        {
            var strict = (Encoding)encoding.Clone();
            strict.EncoderFallback = EncoderFallback.ExceptionFallback;
            body = strict.GetBytes(text);
        }
        catch (EncoderFallbackException)
        {
            return new UTF8Encoding(false).GetBytes(text);
        }

        if (!original.HasBom) return body;
        var preamble = encoding.GetPreamble();
        return preamble.Concat(body).ToArray();
    }
}
