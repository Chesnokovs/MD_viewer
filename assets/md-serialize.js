/* MdViewer — turns edited document HTML back into Markdown.
   Only blocks the user changed or added pass through here; untouched blocks are
   kept from the original source by the host, so nothing else in the file is
   reformatted. Whatever has no Markdown spelling is written out as HTML, which
   Markdig passes through unchanged. */
(function () {
  "use strict";

  var BLOCK_TAGS = {
    ADDRESS: 1, ARTICLE: 1, ASIDE: 1, BLOCKQUOTE: 1, DD: 1, DETAILS: 1, DIV: 1, DL: 1, DT: 1,
    FIELDSET: 1, FIGCAPTION: 1, FIGURE: 1, FOOTER: 1, FORM: 1, H1: 1, H2: 1, H3: 1, H4: 1,
    H5: 1, H6: 1, HEADER: 1, HR: 1, LI: 1, MAIN: 1, NAV: 1, OL: 1, P: 1, PRE: 1, SECTION: 1,
    SUMMARY: 1, TABLE: 1, UL: 1
  };

  function isBlock(node) {
    return node.nodeType === 1 && BLOCK_TAGS[node.tagName] === 1;
  }

  /* ---------- Inline ---------- */

  function escapeText(text, ctx) {
    var out = text.replace(/​/g, "").replace(/ /g, " ").replace(/([\\`*_\[\]<~])/g, "\\$1");
    if (ctx.inTable) out = out.replace(/\|/g, "\\|");
    return out;
  }

  /* Markdown emphasis may not start or end with a space, so whitespace moves outside. */
  function wrap(marker, content) {
    var m = /^(\s*)([\s\S]*?)(\s*)$/.exec(content);
    if (!m[2]) return content;
    return m[1] + marker + m[2] + marker + m[3];
  }

  function codeSpan(text) {
    var longest = 0;
    (text.match(/`+/g) || []).forEach(function (run) { longest = Math.max(longest, run.length); });
    var fence = new Array(longest + 2).join("`");
    var pad = /^`|`$/.test(text) || /^ .* $/.test(text) ? " " : "";
    return fence + pad + text + pad + fence;
  }

  function destination(href) {
    return /[\s()<>]/.test(href) ? "<" + href.replace(/[<>]/g, encodeURIComponent) + ">" : href;
  }

  function titlePart(title) {
    return title ? " \"" + title.replace(/"/g, "\\\"") + "\"" : "";
  }

  function link(a, ctx) {
    if (a.classList.contains("footnote-back-ref")) return "";
    if (a.classList.contains("footnote-ref")) {
      var number = parseInt(a.textContent, 10);
      var label = ctx.footnotes[number - 1] || String(number);
      return "[^" + label + "]";
    }

    var href = a.getAttribute("href") || "";
    var text = inline(a, ctx);
    if (/^(https?:|mailto:)/i.test(href)) {
      var bare = href.replace(/^mailto:/i, "");
      if (text === escapeText(bare, ctx) && !a.title) return "<" + bare + ">";
    }
    return "[" + (text || escapeText(href, ctx)) + "](" + destination(href) + titlePart(a.getAttribute("title")) + ")";
  }

  function image(img) {
    var src = img.getAttribute("data-md-src") || img.getAttribute("src") || "";
    /* The editor copies text styles such as font-size onto inserted pictures; only a size
       the author gave is worth keeping as HTML. */
    var sized = img.hasAttribute("width") || img.hasAttribute("height") ||
      /(^|;)\s*(width|height|max-width|max-height)\s*:/i.test(img.getAttribute("style") || "");
    if (sized) {
      var copy = img.cloneNode(false);
      copy.setAttribute("src", src);
      copy.removeAttribute("data-md-src");
      return copy.outerHTML;
    }
    var alt = (img.getAttribute("alt") || "").replace(/([\[\]\\])/g, "\\$1");
    return "![" + alt + "](" + destination(src) + titlePart(img.getAttribute("title")) + ")";
  }

  function inlineNode(node, ctx) {
    if (node.nodeType === 3) return escapeText(node.nodeValue, ctx);
    if (node.nodeType !== 1) return "";

    switch (node.tagName) {
      case "STRONG": case "B": return wrap("**", inline(node, ctx));
      case "EM": case "I": return wrap("*", inline(node, ctx));
      case "DEL": case "S": case "STRIKE": return wrap("~~", inline(node, ctx));
      case "MARK": return wrap("==", inline(node, ctx));
      case "INS": return wrap("++", inline(node, ctx));
      case "SUB": return wrap("~", inline(node, ctx));
      case "SUP": return wrap("^", inline(node, ctx));
      case "CODE": return codeSpan(node.textContent);
      case "BR": return "\\\n";
      case "A": return link(node, ctx);
      case "IMG": return image(node);
      case "INPUT": return "";
      case "ABBR": case "SPAN": case "FONT": return inline(node, ctx);
      default:
        if (isBlock(node)) return inline(node, ctx);
        return node.outerHTML;
    }
  }

  function inlineNodes(nodes, ctx) {
    var out = "";
    for (var i = 0; i < nodes.length; i++) out += inlineNode(nodes[i], ctx);
    return out;
  }

  function inline(element, ctx) {
    return inlineNodes(element.childNodes, ctx);
  }

  /* A line that would read as a heading, list item or quote is escaped so it stays text. */
  function paragraph(text) {
    /* Line breaks at either end are the editor's placeholders, not the author's. */
    text = text.replace(/^(\s*\\\n)+/, "").replace(/(\\\n\s*)+$/, "").replace(/^[ \t]+|[ \t]+$/g, "");
    return text.split("\n").map(function (line) {
      return line.replace(/^(\s*)(#{1,6}(?=\s|$)|[>+-](?=\s|$)|\d+(?=[.)](\s|$)))/, "$1\\$2");
    }).join("\n");
  }

  /* ---------- Blocks ---------- */

  function indentRest(text, pad) {
    return text.split("\n").map(function (line, i) {
      return i === 0 || line === "" ? line : pad + line;
    }).join("\n");
  }

  function prefixLines(text, prefix) {
    return text.split("\n").map(function (line) {
      return line === "" ? prefix.trimEnd() : prefix + line;
    }).join("\n");
  }

  /* Splits a container's children into paragraphs of loose inline content and blocks. */
  function parts(nodes, ctx) {
    var out = [];
    var run = [];

    function flush() {
      var text = paragraph(inlineNodes(run, ctx));
      run = [];
      if (text.trim()) out.push({ text: text, list: false });
    }

    for (var i = 0; i < nodes.length; i++) {
      var node = nodes[i];
      if (isBlock(node)) {
        flush();
        var text = block(node, ctx);
        if (text.trim()) out.push({ text: text, list: node.tagName === "UL" || node.tagName === "OL" });
      } else {
        run.push(node);
      }
    }
    flush();
    return out;
  }

  function blocks(element, ctx) {
    return parts(element.childNodes, ctx).map(function (p) { return p.text; }).join("\n\n");
  }

  /* Code as plain lines. Enter in an edited code block makes <br> or <div> lines, which
     textContent would run together. */
  function codeText(node) {
    var out = "";
    Array.prototype.forEach.call(node.childNodes, function (child) {
      if (child.nodeType === 3) out += child.nodeValue.replace(/​/g, "");
      else if (child.nodeType !== 1) return;
      else if (child.tagName === "BR") out += "\n";
      else if (isBlock(child)) out += (out && !/\n$/.test(out) ? "\n" : "") + codeText(child).replace(/\n?$/, "\n");
      else out += codeText(child);
    });
    return out;
  }

  function fence(pre) {
    var code = pre.querySelector("code") || pre;
    /* The highlighter adds a language it guessed; data-md-lang keeps the one the file named. */
    var match = /language-(\S+)/.exec(code.className || "");
    var language = code.hasAttribute("data-md-lang") ? code.getAttribute("data-md-lang")
      : match ? match[1] : (pre.classList.contains("mermaid") ? "mermaid" : "");
    /* A trailing <br> is only the editor's placeholder for an empty last line. */
    var text = codeText(code).replace(/\n+$/, "");
    var longest = 2;
    (text.match(/`{3,}/g) || []).forEach(function (run) { longest = Math.max(longest, run.length); });
    var marks = new Array(longest + 2).join("`");
    return marks + language + "\n" + text + "\n" + marks;
  }

  function list(element, ctx) {
    var ordered = element.tagName === "OL";
    var number = ordered ? parseInt(element.getAttribute("start") || "1", 10) : 0;
    var items = [];
    var loose = false;

    Array.prototype.forEach.call(element.children, function (li) {
      if (li.tagName !== "LI") return;
      var marker = ordered ? (number++) + ". " : "- ";
      var task = li.querySelector(":scope > input[type=checkbox]");
      var itemParts = parts(li.childNodes, ctx);
      if (Array.prototype.some.call(li.children, function (c) { return c.tagName === "P"; })) loose = true;

      var body = "";
      itemParts.forEach(function (p, i) {
        if (i > 0) body += p.list && !loose ? "\n" : "\n\n";
        body += p.text;
      });
      if (task) body = "[" + (task.checked ? "x" : " ") + "] " + body.replace(/^\s+/, "");
      items.push(indentRest(marker + body, new Array(marker.length + 1).join(" ")));
    });

    return items.join(loose ? "\n\n" : "\n");
  }

  function table(element, ctx) {
    var rows = Array.prototype.slice.call(element.rows);
    if (rows.length === 0) return "";
    var tableCtx = { footnotes: ctx.footnotes, inTable: true };

    function cells(row) {
      return Array.prototype.map.call(row.cells, function (cell) {
        return inline(cell, tableCtx).replace(/\\\n|\n/g, " ").trim();
      });
    }

    var head = cells(rows[0]);
    var align = Array.prototype.map.call(rows[0].cells, function (cell) {
      var a = (cell.style.textAlign || cell.getAttribute("align") || "").toLowerCase();
      return a === "center" ? ":---:" : a === "right" ? "---:" : a === "left" ? ":---" : "---";
    });
    var lines = ["| " + head.join(" | ") + " |", "| " + align.join(" | ") + " |"];
    rows.slice(1).forEach(function (row) {
      var values = cells(row);
      while (values.length < head.length) values.push("");
      lines.push("| " + values.slice(0, head.length).join(" | ") + " |");
    });
    return lines.join("\n");
  }

  function definitionList(element, ctx) {
    var out = [];
    Array.prototype.forEach.call(element.children, function (child) {
      if (child.tagName === "DT") {
        if (out.length) out.push("");
        out.push(paragraph(inline(child, ctx)));
      } else if (child.tagName === "DD") {
        out.push(":   " + indentRest(blocks(child, ctx), "    "));
      }
    });
    return out.join("\n");
  }

  function alert(element, ctx) {
    var match = /markdown-alert-(\w+)/.exec(element.className);
    var kind = match ? match[1].toUpperCase() : "NOTE";
    var content = Array.prototype.filter.call(element.childNodes, function (n) {
      return !(n.nodeType === 1 && n.classList.contains("markdown-alert-title"));
    });
    var body = parts(content, ctx).map(function (p) { return p.text; }).join("\n\n");
    return prefixLines("[!" + kind + "]" + (body ? "\n" + body : ""), "> ");
  }

  function math(element) {
    var text = element.textContent.trim().replace(/^\\\[\s*/, "").replace(/\s*\\\]$/, "");
    return "$$\n" + text + "\n$$";
  }

  function block(element, ctx) {
    var tag = element.tagName;
    if (/^H[1-6]$/.test(tag)) {
      var level = Number(tag[1]);
      var text = inline(element, ctx).replace(/\\\n|\n/g, " ").trim();
      return text ? new Array(level + 1).join("#") + " " + text : "";
    }

    switch (tag) {
      case "P":
        /* The editor sometimes leaves a list or another paragraph inside a <p>. */
        if (Array.prototype.some.call(element.childNodes, isBlock)) return blocks(element, ctx);
        return paragraph(inline(element, ctx));
      case "UL": case "OL": return list(element, ctx);
      case "BLOCKQUOTE":
        /* An emptied quote is gone, not a stray ">" line. */
        var quoted = blocks(element, ctx);
        return quoted.trim() ? prefixLines(quoted, "> ") : "";
      case "PRE": return fence(element);
      case "TABLE": return table(element, ctx);
      case "HR": return "---";
      case "DL": return definitionList(element, ctx);
      case "DIV":
        if (element.classList.contains("markdown-alert")) return alert(element, ctx);
        if (element.classList.contains("math")) return math(element);
        if (Array.prototype.some.call(element.childNodes, isBlock)) return blocks(element, ctx);
        return paragraph(inline(element, ctx));
      default:
        if (isBlock(element)) return element.outerHTML;
        return paragraph(inlineNode(element, ctx));
    }
  }

  window.MdSerialize = {
    isBlock: isBlock,
    /* One element of the document as Markdown. */
    block: function (element, footnotes) {
      return block(element, { footnotes: footnotes || [], inTable: false });
    },
    /* Loose inline nodes (text typed straight into the page) as one paragraph. */
    inline: function (nodes, footnotes) {
      return paragraph(inlineNodes(nodes, { footnotes: footnotes || [], inTable: false }));
    }
  };
})();
