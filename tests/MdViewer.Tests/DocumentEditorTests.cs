using System.Text;
using Xunit;

namespace MdViewer.Tests;

public class DocumentEditorTests
{
    private const string Source =
        "---\ntitle: x\n---\n\n# Title\n\nFirst  paragraph with __odd__ style.\n\n*[HTML]: HyperText Markup Language\n\n- a\n- b\n\nLast paragraph.\n";

    private static (string Source, IReadOnlyList<BlockSpan> Blocks) Parse(string source) =>
        (source, MarkdownRenderer.Render(source).Blocks);

    private static SaveItem Keep(int i) => new SaveItem.Keep(i);
    private static SaveItem Insert(string md) => new SaveItem.Insert(md);

    [Fact]
    public void Blocks_cover_exactly_their_own_text()
    {
        var (src, blocks) = Parse(Source);
        var texts = blocks.Select(b => src[b.Start..b.End]).ToArray();
        Assert.Equal(new[] { "# Title", "First  paragraph with __odd__ style.", "- a\n- b", "Last paragraph." }, texts);
    }

    [Fact]
    public void Keeping_everything_changes_nothing()
    {
        var (src, blocks) = Parse(Source);
        var items = Enumerable.Range(0, blocks.Count).Select(Keep).ToList();
        Assert.Equal(src, DocumentEditor.Apply(src, blocks, items, "\n"));
    }

    [Fact]
    public void Only_the_edited_block_is_rewritten()
    {
        var (src, blocks) = Parse(Source);
        var result = DocumentEditor.Apply(src, blocks,
            new[] { Keep(0), Insert("First paragraph, **edited**."), Keep(2), Keep(3) }, "\n");

        Assert.Equal(src.Replace("First  paragraph with __odd__ style.", "First paragraph, **edited**."), result);
        Assert.Contains("---\ntitle: x\n---", result);
        Assert.Contains("*[HTML]: HyperText Markup Language", result);
    }

    [Fact]
    public void A_new_block_lands_between_its_neighbours()
    {
        var (src, blocks) = Parse(Source);
        var result = DocumentEditor.Apply(src, blocks,
            new[] { Keep(0), Insert("## New section"), Keep(1), Keep(2), Keep(3) }, "\n");

        Assert.Contains("# Title\n\n## New section\n\nFirst  paragraph", result);
    }

    [Fact]
    public void A_deleted_block_takes_its_blank_line_with_it()
    {
        var (src, blocks) = Parse(Source);
        var result = DocumentEditor.Apply(src, blocks, new[] { Keep(0), Keep(1), Keep(3) }, "\n");

        Assert.DoesNotContain("- a", result);
        Assert.Contains("Language\n\nLast paragraph.\n", result);
    }

    [Fact]
    public void Deleting_the_last_block_keeps_the_final_newline()
    {
        var (src, blocks) = Parse(Source);
        var result = DocumentEditor.Apply(src, blocks, new[] { Keep(0), Keep(1), Keep(2) }, "\n");

        Assert.EndsWith("- a\n- b\n", result);
    }

    [Fact]
    public void Text_added_at_the_end_follows_the_last_block()
    {
        var (src, blocks) = Parse(Source);
        var result = DocumentEditor.Apply(src, blocks,
            new[] { Keep(0), Keep(1), Keep(2), Keep(3), Insert("Appendix.") }, "\n");

        Assert.EndsWith("Last paragraph.\n\nAppendix.\n", result);
    }

    [Fact]
    public void A_paragraph_split_in_two_replaces_the_original()
    {
        var (src, blocks) = Parse(Source);
        var result = DocumentEditor.Apply(src, blocks,
            new[] { Keep(0), Insert("First half."), Insert("Second half."), Keep(2), Keep(3) }, "\n");

        Assert.Contains("# Title\n\nFirst half.\n\nSecond half.\n\n*[HTML]", result);
        Assert.DoesNotContain("__odd__", result);
    }

    [Fact]
    public void Edited_neighbours_keep_a_hidden_definition_between_them()
    {
        // Blocks 1 and 2 are both edited and a new paragraph is typed after block 1;
        // the abbreviation definition between them must not move.
        var (src, blocks) = Parse(Source);
        var result = DocumentEditor.Apply(src, blocks, new SaveItem[]
        {
            Keep(0), new SaveItem.Insert("First, edited.", 1), Insert("Typed after it."),
            new SaveItem.Insert("- a\n- c", 2), Keep(3),
        }, "\n");

        Assert.Contains("First, edited.\n\nTyped after it.\n\n*[HTML]: HyperText Markup Language\n\n- a\n- c\n\nLast", result);
    }

    [Fact]
    public void Footnote_labels_come_without_the_caret()
    {
        var rendered = MarkdownRenderer.Render("Text[^note] and[^2].\n\n[^note]: One.\n[^2]: Two.\n");
        Assert.Equal(new[] { "note", "2" }, rendered.FootnoteLabels);
    }

    [Fact]
    public void Inserted_text_uses_the_file_line_endings()
    {
        var src = Source.Replace("\n", "\r\n");
        var blocks = MarkdownRenderer.Render(src).Blocks;
        var result = DocumentEditor.Apply(src, blocks,
            new[] { Keep(0), Insert("- one\n- two"), Keep(2), Keep(3) }, "\r\n");

        Assert.Contains("# Title\r\n\r\n- one\r\n- two\r\n\r\n*[HTML]", result);
        Assert.DoesNotContain("\n\n", result.Replace("\r\n", "|"));
    }

    [Fact]
    public void Raw_html_between_blocks_survives_their_removal()
    {
        var src = "Before.\n\n<details>\n<summary>More</summary>\n\nInside.\n\n</details>\n\nAfter.\n";
        var blocks = MarkdownRenderer.Render(src).Blocks;
        Assert.Equal(3, blocks.Count);

        var result = DocumentEditor.Apply(src, blocks, new[] { Keep(0), Keep(2) }, "\n");
        Assert.Equal("Before.\n\n<details>\n<summary>More</summary>\n\n</details>\n\nAfter.\n", result);
    }

    [Fact]
    public void Removing_the_last_blocks_together_keeps_one_final_newline()
    {
        var (src, blocks) = Parse(Source);
        var result = DocumentEditor.Apply(src, blocks, new[] { Keep(0), Keep(1) }, "\n");

        Assert.EndsWith("First  paragraph with __odd__ style.\n\n*[HTML]: HyperText Markup Language\n", result);
    }

    [Fact]
    public void Replacing_the_whole_text_keeps_only_what_the_page_never_showed()
    {
        // Select all and type: every block goes, and the new text takes the first one's place.
        var (src, blocks) = Parse(Source);
        var result = DocumentEditor.Apply(src, blocks, new[] { Insert("Brand new.") }, "\n");

        Assert.Equal("---\ntitle: x\n---\n\nBrand new.\n\n*[HTML]: HyperText Markup Language\n", result);
    }

    [Fact]
    public void Empty_document_gets_its_first_text()
    {
        var result = DocumentEditor.Apply("", Array.Empty<BlockSpan>(), new[] { Insert("# Hello") }, "\n");
        Assert.Equal("# Hello\n", result);
    }

    [Fact]
    public void Kept_blocks_out_of_order_are_refused()
    {
        var (src, blocks) = Parse(Source);
        Assert.Throws<ArgumentException>(() => DocumentEditor.Apply(src, blocks, new[] { Keep(2), Keep(1) }, "\n"));
        Assert.Throws<ArgumentException>(() => DocumentEditor.Apply(src, blocks, new[] { Keep(9) }, "\n"));
    }

    [Fact]
    public void Encoding_round_trips_utf8_with_bom()
    {
        var original = MarkdownRenderer.ReadText(Encoding.UTF8.GetPreamble().Concat(Encoding.UTF8.GetBytes("# A")).ToArray());
        var bytes = DocumentEditor.Encode("# Б", original);
        Assert.Equal(new byte[] { 0xEF, 0xBB, 0xBF }, bytes[..3]);
        Assert.Equal("# Б", Encoding.UTF8.GetString(bytes, 3, bytes.Length - 3));
    }

    [Fact]
    public void Legacy_code_page_that_cannot_hold_the_text_switches_to_utf8()
    {
        var original = new TextFile("x", Encoding.Latin1, false, "\n");
        var bytes = DocumentEditor.Encode("Привет", original);
        Assert.Equal("Привет", Encoding.UTF8.GetString(bytes));
    }

    [Fact]
    public void Copied_pictures_never_overwrite_a_different_file()
    {
        var root = Directory.CreateTempSubdirectory("mdviewer-test-");
        try
        {
            var a = Path.Combine(root.FullName, "a.png");
            var b = Path.Combine(root.FullName, "sub", "a.png");
            Directory.CreateDirectory(Path.GetDirectoryName(b)!);
            File.WriteAllBytes(a, new byte[] { 1, 2, 3 });
            File.WriteAllBytes(b, new byte[] { 9 });
            var doc = Path.Combine(root.FullName, "doc");

            var first = MainForm.CopyIntoImages(a, doc);
            Assert.Equal(Path.Combine(doc, "images", "a.png"), first);
            Assert.Equal(first, MainForm.CopyIntoImages(a, doc));               // same picture: reused
            Assert.Equal(Path.Combine(doc, "images", "a-2.png"), MainForm.CopyIntoImages(b, doc));
        }
        finally
        {
            root.Delete(recursive: true);
        }
    }

    [Fact]
    public void Line_endings_are_detected()
    {
        Assert.Equal("\r\n", MarkdownRenderer.ReadText(Encoding.UTF8.GetBytes("a\r\nb\r\n")).NewLine);
        Assert.Equal("\n", MarkdownRenderer.ReadText(Encoding.UTF8.GetBytes("a\nb\n")).NewLine);
    }
}
