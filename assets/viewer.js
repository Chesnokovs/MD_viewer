/* MdViewer — page logic: rendering, table of contents, find, theme, editing. */
(function () {
  "use strict";

  var host = window.chrome && window.chrome.webview ? window.chrome.webview : null;
  var docEl = document.getElementById("doc");
  var scroller = document.getElementById("scroller");
  var tocEl = document.getElementById("toc");
  var nameEl = document.getElementById("doc-name");
  var versionEl = document.getElementById("empty-version");
  var findBar = document.getElementById("findbar");
  var findInput = document.getElementById("find-input");
  var findCount = document.getElementById("find-count");
  var themeButton = document.getElementById("btn-theme");
  var editButton = document.getElementById("btn-edit");
  var editLabel = document.getElementById("edit-label");
  var toolbar = document.getElementById("edit-toolbar");
  var styleSelect = document.getElementById("tb-style");
  var saveButton = document.getElementById("btn-save");
  var dirtyNote = document.getElementById("dirty-note");
  var dialogBackdrop = document.getElementById("dialog-backdrop");

  /* A heading counts as current once it reaches this far below the top of the page. */
  var ACTIVE_MARGIN = 44;
  /* A one-letter query in a big document can match tens of thousands of times, and
     every match costs a Range. Past this point the counter just says "and more". */
  var MAX_MATCHES = 4000;

  var theme = "system";
  var baseUrl = "";
  var headings = [];
  var headingOffsets = [];
  var activeIndex = -1;
  var matches = [];
  var matchIndex = -1;
  var matchesCapped = false;
  var textNodes = null;
  var remeasureQueued = false;
  var docName = "";

  function post(message) {
    if (host) host.postMessage(message);
  }

  /* Distance from the top of the scrollable content, robust to positioned ancestors. */
  function offsetWithin(element) {
    var top = 0;
    while (element && element !== scroller) {
      top += element.offsetTop;
      element = element.offsetParent;
    }
    return top;
  }

  /* ---------- Theme ---------- */

  function resolveTheme(value) {
    if (value === "dark" || value === "light") return value;
    return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  }

  var THEME_TITLES = {
    system: "Theme: follows Windows (Ctrl+D)",
    light: "Theme: light (Ctrl+D)",
    dark: "Theme: dark (Ctrl+D)"
  };

  function applyTheme(value) {
    theme = value;
    document.documentElement.dataset.theme = resolveTheme(value);
    document.documentElement.dataset.themeMode = value;
    themeButton.title = THEME_TITLES[value] || THEME_TITLES.system;
  }

  /* Light, dark, then back to following Windows: three states, one key. */
  function cycleTheme() {
    var next = theme === "light" ? "dark" : theme === "dark" ? "system" : "light";
    applyTheme(next);
    post({ type: "theme", value: next });
  }

  /* ---------- Table of contents ---------- */

  function setTocVisible(visible) {
    document.body.classList.toggle("no-toc", !visible);
    post({ type: "toc", value: visible });
    scheduleRemeasure();
  }

  function slugify(text, used) {
    var base = text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/g, "") || "section";
    var id = base;
    var n = 2;
    while (used[id]) id = base + "-" + n++;
    used[id] = true;
    return id;
  }

  function buildToc() {
    headings = Array.prototype.slice.call(docEl.querySelectorAll("h1, h2, h3, h4"));
    tocEl.textContent = "";
    activeIndex = -1;

    if (headings.length === 0) {
      var note = document.createElement("div");
      note.className = "toc-empty";
      note.textContent = "No headings";
      tocEl.appendChild(note);
      headingOffsets = [];
      return;
    }

    var used = {};
    var top = Math.min.apply(null, headings.map(function (h) { return Number(h.tagName[1]); }));
    var list = document.createDocumentFragment();

    headings.forEach(function (heading) {
      if (!heading.id) heading.id = slugify(heading.textContent, used);
      var link = document.createElement("a");
      link.href = "#" + heading.id;
      link.textContent = heading.textContent;
      link.className = "lvl-" + Math.min(Number(heading.tagName[1]) - top, 4);
      list.appendChild(link);
    });

    tocEl.appendChild(list);
    measureHeadings();
  }

  /* Heading positions are read once here instead of on every scroll frame: asking
     each heading for its rectangle while scrolling forced a layout per frame, which
     is what made long documents stutter. */
  function measureHeadings() {
    headingOffsets = headings.map(offsetWithin);
    activeIndex = -1;
    updateActiveHeading();
  }

  function scheduleRemeasure() {
    if (remeasureQueued || headings.length === 0) return;
    remeasureQueued = true;
    requestAnimationFrame(function () {
      remeasureQueued = false;
      measureHeadings();
    });
  }

  function updateActiveHeading() {
    if (headingOffsets.length === 0) return;

    var limit = scroller.scrollTop + ACTIVE_MARGIN;
    var low = 0;
    var high = headingOffsets.length - 1;
    var found = 0;

    while (low <= high) {
      var mid = (low + high) >> 1;
      if (headingOffsets[mid] <= limit) {
        found = mid;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }

    if (found === activeIndex) return;
    activeIndex = found;

    var links = tocEl.children;
    for (var i = 0; i < links.length; i++) links[i].classList.toggle("active", i === found);

    var active = links[found];
    if (!active || !active.scrollIntoView) return;
    var box = active.getBoundingClientRect();
    var pane = tocEl.parentElement.getBoundingClientRect();
    if (box.top < pane.top + 8 || box.bottom > pane.bottom - 8) {
      active.scrollIntoView({ block: "nearest" });
    }
  }

  function scrollToElement(element) {
    scroller.scrollTo({ top: Math.max(offsetWithin(element) - 16, 0), behavior: "smooth" });
  }

  /* ---------- Rendering ---------- */

  /* Two or more characters before the colon: a real scheme, not a "C:" drive letter. */
  var SCHEME = /^[a-z][a-z0-9+.-]+:/i;
  var ABSOLUTE = /^([a-z][a-z0-9+.-]+:|\/\/|#)/i;

  /* Relative paths are resolved against the document's own folder, which the host
     spells out in baseUrl. A backslash in a path is a Windows habit, not a URL. */
  function resolveMedia(path) {
    if (!path || !baseUrl || ABSOLUTE.test(path)) return path;
    try {
      return new URL(path.replace(/\\/g, "/"), baseUrl).href;
    } catch (error) {
      return path;
    }
  }

  function rewriteMedia() {
    docEl.querySelectorAll("img[src], source[src], video[src], audio[src], video[poster]").forEach(function (element) {
      if (element.hasAttribute("src")) {
        /* The address as the document wrote it, so an edited block saves it unchanged. */
        element.setAttribute("data-md-src", element.getAttribute("src"));
        element.setAttribute("src", resolveMedia(element.getAttribute("src")));
      }
      if (element.hasAttribute("poster")) element.setAttribute("poster", resolveMedia(element.getAttribute("poster")));
    });
    docEl.querySelectorAll("img[srcset], source[srcset]").forEach(function (element) {
      var rewritten = element.getAttribute("srcset").split(",").map(function (candidate) {
        var parts = candidate.trim().split(/\s+/);
        parts[0] = resolveMedia(parts[0]);
        return parts.join(" ");
      }).join(", ");
      element.setAttribute("srcset", rewritten);
    });
  }

  /* Raw HTML in the document is allowed to style and structure, not to steer the
     page. A <meta http-equiv="refresh"> would navigate without a click (the host
     refuses that navigation too); <base> would silently repoint every link. The
     policy header blocks the rest. */
  function stripControlElements() {
    docEl.querySelectorAll("meta, base, link, iframe, object, embed, form").forEach(function (element) {
      element.remove();
    });
  }

  function highlightBlock(block) {
    var named = /language-(\S+)/.exec(block.className || "");
    block.setAttribute("data-md-lang", named ? named[1] : "");
    try {
      window.hljs.highlightElement(block);
    } catch (error) {
      block.classList.add("hljs"); /* An unsupported language just stays unstyled. */
    }
  }

  /* Measured on a document with 400 fenced blocks: highlighting the lot costs about
     18 ms, so it is done up front. Deferring it until each block scrolls into view
     saved that 18 ms and cost an observer plus a stale find index. */
  function highlightCode() {
    if (!window.hljs) return;
    docEl.querySelectorAll("pre code:not(.hljs)").forEach(highlightBlock);
  }

  function render(message) {
    var scrollTop = message.keepScroll ? scroller.scrollTop : 0;
    baseUrl = message.baseUrl || "";

    var stayEditing = editing && message.keepEditing === true;
    setEditing(false);

    clearFind();
    textNodes = null;
    docEl.innerHTML = message.html;
    document.body.classList.remove("empty");
    canEdit = true;
    footnotes = message.footnotes || [];
    snapshots = null;
    docName = message.name || "";
    nameEl.title = message.path || "";
    setDirty(false);
    setSaving(false);
    diskChanged = false;

    stripControlElements();
    rewriteMedia();
    markBlocks();
    scroller.scrollTop = scrollTop;
    /* Highlight before measuring: the table of contents caches heading positions and
       must not read them while the code blocks are still being rewritten. */
    highlightCode();
    buildToc();

    if (stayEditing) setEditing(true);
    else scroller.focus({ preventScroll: true });
    if (!findBar.hidden && findInput.value) newSearch(findInput.value, false);
  }

  function showError(text) {
    setEditing(false);
    canEdit = false;
    setDirty(false);
    clearFind();
    textNodes = null;
    docEl.textContent = "";
    var box = document.createElement("div");
    box.className = "load-error";
    box.textContent = text;
    docEl.appendChild(box);
    document.body.classList.remove("empty");
    tocEl.textContent = "";
    headings = [];
    headingOffsets = [];
  }

  /* ---------- Find ---------- */

  var supportsHighlight = typeof CSS !== "undefined" && CSS.highlights;

  function clearFind() {
    matches = [];
    matchIndex = -1;
    matchesCapped = false;
    if (supportsHighlight) {
      CSS.highlights.delete("find-all");
      CSS.highlights.delete("find-current");
    }
    findCount.textContent = "0/0";
  }

  /* Walking the whole document per keystroke was the expensive part of typing in the
     find bar, so the node list is kept until the document changes. */
  function documentTextNodes() {
    if (textNodes) return textNodes;

    var walker = document.createTreeWalker(docEl, NodeFilter.SHOW_TEXT, {
      acceptNode: function (node) {
        if (!node.nodeValue || !node.nodeValue.trim()) return NodeFilter.FILTER_REJECT;
        var parent = node.parentElement;
        if (!parent || parent.closest("script, style")) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      },
    });

    textNodes = [];
    var node;
    while ((node = walker.nextNode())) textNodes.push(node);
    return textNodes;
  }

  function showCount() {
    if (matches.length === 0) {
      findCount.textContent = "0/0";
      return;
    }
    findCount.textContent = (matchIndex + 1) + "/" + matches.length + (matchesCapped ? "+" : "");
  }

  function search(query) {
    clearFind();
    if (!query) return;

    var needle = query.toLowerCase();
    var nodes = documentTextNodes();

    for (var i = 0; i < nodes.length && !matchesCapped; i++) {
      var node = nodes[i];
      var text = node.nodeValue.toLowerCase();
      var from = 0;
      var at;
      while ((at = text.indexOf(needle, from)) !== -1) {
        var range = document.createRange();
        range.setStart(node, at);
        range.setEnd(node, at + needle.length);
        matches.push(range);
        from = at + needle.length;
        if (matches.length >= MAX_MATCHES) {
          matchesCapped = true;
          break;
        }
      }
    }

    if (supportsHighlight && matches.length) {
      CSS.highlights.set("find-all", new Highlight(...matches));
    }
  }

  /* A query the user just typed jumps to the match nearest where they are looking.
     Pass scroll false when the document was reloaded under them: the matches have to
     be rebuilt, but moving the page they were reading would be rude. */
  function newSearch(query, scroll) {
    search(query);
    if (matches.length === 0) {
      showCount();
      return;
    }
    matchIndex = nearestMatch();
    focusMatch(scroll === false ? null : "instant");
  }

  function nearestMatch() {
    for (var i = 0; i < matches.length; i++) {
      if (matches[i].getBoundingClientRect().top > 60) return i;
    }
    return 0;
  }

  function focusMatch(behavior) {
    if (matches.length === 0) return;
    showCount();

    if (supportsHighlight) {
      CSS.highlights.set("find-current", new Highlight(matches[matchIndex]));
    }
    if (!behavior) return;

    var box = matches[matchIndex].getBoundingClientRect();
    var target = scroller.scrollTop + box.top - scroller.clientHeight / 2;
    scroller.scrollTo({ top: Math.max(target, 0), behavior: behavior });
  }

  function step(delta) {
    if (matches.length === 0) return;
    matchIndex = (matchIndex + delta + matches.length) % matches.length;
    focusMatch("smooth");
  }

  function openFind() {
    findBar.hidden = false;
    findInput.focus();
    findInput.select();
  }

  function closeFind() {
    findBar.hidden = true;
    clearFind();
    findInput.value = "";
  }

  /* ---------- Editing ----------
     The page itself becomes the editor. Every block that came from the Markdown
     carries data-md-block with its index in the source; a save reports, in document
     order, which of those blocks are still there untouched and supplies Markdown only
     for what changed, so the host can leave every other byte of the file alone. */

  var BLOCK = "data-md-block";
  var editing = false;
  var canEdit = false;
  var dirty = false;
  var saving = false;
  var diskChanged = false;
  var footnotes = [];
  var snapshots = null;
  var savedRange = null;
  var tocTimer = 0;
  var editFindTimer = 0;

  /* Fenced code puts the marker on the inner <code>; the block is the <pre>. Anything
     else the source produced without a marker (raw HTML, footnotes) is shown but not
     editable here, and is written back exactly as it was. An element that only wraps
     marked blocks, such as a <details> written in HTML, stays open to edits inside. */
  function markBlocks() {
    docEl.querySelectorAll("pre > code[" + BLOCK + "]").forEach(function (code) {
      code.parentElement.setAttribute(BLOCK, code.getAttribute(BLOCK));
      code.removeAttribute(BLOCK);
    });
    markChildren(docEl);
  }

  function markChildren(container) {
    Array.prototype.forEach.call(container.children, function (child) {
      if (child.hasAttribute(BLOCK)) return;
      if (child.querySelector("[" + BLOCK + "]")) {
        child.setAttribute("data-md-wrap", "");
        markChildren(child);
      } else {
        child.setAttribute("data-md-raw", "");
        child.setAttribute("contenteditable", "false");
      }
    });
  }

  /* A block counts as untouched while its markup is what it was when editing began.
     Checkboxes are switched on and off with the mode, so that attribute is ignored. */
  function fingerprint(element) {
    return element.outerHTML.replace(/<input\b[^>]*>/gi, function (tag) {
      return tag.replace(/\sdisabled(="[^"]*")?/i, "");
    });
  }

  function takeSnapshots() {
    snapshots = {};
    docEl.querySelectorAll("[" + BLOCK + "]").forEach(function (element) {
      snapshots[element.getAttribute(BLOCK)] = fingerprint(element);
    });
  }

  function setEditing(on) {
    if (on && !canEdit) return;
    if (on === editing) return;
    editing = on;

    if (on) {
      if (!snapshots) takeSnapshots();
      if (!docEl.firstElementChild) docEl.innerHTML = "<p><br></p>"; /* somewhere to type */
      docEl.setAttribute("contenteditable", "true");
      try { document.execCommand("defaultParagraphSeparator", false, "p"); } catch (error) { /* older engine */ }
    } else {
      docEl.removeAttribute("contenteditable");
      savedRange = null;
    }

    docEl.querySelectorAll("input[type=checkbox]").forEach(function (box) { box.disabled = !on; });
    document.body.classList.toggle("editing", on);
    toolbar.hidden = !on;
    editButton.setAttribute("aria-checked", on ? "true" : "false");
    editLabel.textContent = on ? "Editing" : "Read-only";
    editButton.title = on ? "Back to reading (Ctrl+E)" : "Turn editing on (Ctrl+E)";
    updateDirtyNote();
    updateToolbarState();
    scheduleRemeasure();
  }

  function setDirty(value) {
    if (dirty !== value) {
      dirty = value;
      post({ type: "dirty", value: value });
    }
    nameEl.textContent = docName + (dirty ? " ●" : "");
    if (!dirty) diskChanged = false;
    updateDirtyNote();
  }

  function setSaving(value) {
    saving = value;
    updateDirtyNote();
  }

  function updateDirtyNote() {
    dirtyNote.hidden = !dirty;
    dirtyNote.lastChild.textContent = diskChanged ? "Unsaved · file changed on disk" : "Unsaved changes";
    saveButton.disabled = !dirty || saving;
    saveButton.textContent = saving ? "Saving…" : "Save";
  }

  /* After any change: the find index and the contents are rebuilt once typing pauses. */
  function changed() {
    fixTaskList();
    setDirty(true);
    textNodes = null;
    clearTimeout(tocTimer);
    tocTimer = setTimeout(buildToc, 400);
    if (!findBar.hidden && findInput.value) {
      clearTimeout(editFindTimer);
      editFindTimer = setTimeout(function () { newSearch(findInput.value, false); }, 300);
    } else {
      clearFind();
    }
  }

  /* ----- Collecting a save ----- */

  function collect() {
    var counts = {};
    docEl.querySelectorAll("[" + BLOCK + "]").forEach(function (element) {
      var key = element.getAttribute(BLOCK);
      counts[key] = (counts[key] || 0) + 1;
    });

    var items = [];
    var state = { last: -1 };
    walk(docEl, items, state, counts);
    return items;
  }

  function walk(container, items, state, counts) {
    var run = [];

    function flush() {
      if (run.length === 0) return;
      var markdown = window.MdSerialize.inline(run, footnotes);
      run = [];
      if (markdown.trim()) items.push({ insert: markdown });
    }

    Array.prototype.forEach.call(container.childNodes, function (node) {
      if (node.nodeType === 3) {
        if (node.nodeValue.trim()) run.push(node);
        return;
      }
      if (node.nodeType !== 1) return;

      var tracked = node.hasAttribute(BLOCK);
      var structural = tracked || node.hasAttribute("data-md-raw") || node.hasAttribute("data-md-wrap") ||
        window.MdSerialize.isBlock(node) || node.querySelector("[" + BLOCK + "]");
      if (!structural) {
        run.push(node); /* text typed loose into the page, or a stray inline element */
        return;
      }
      flush();

      if (node.hasAttribute("data-md-raw")) return; /* stays in the file as written */
      if (tracked) {
        var key = node.getAttribute(BLOCK);
        var index = Number(key);
        /* Enter in the middle of a paragraph copies its marker into both halves: a
           marker seen twice is new text, and so is one that moved above its neighbour. */
        if (counts[key] === 1 && index > state.last && snapshots && snapshots[key] === fingerprint(node)) {
          items.push({ keep: index });
          state.last = index;
        } else {
          items.push({ insert: window.MdSerialize.block(node, footnotes), from: index });
        }
        return;
      }
      if (node.hasAttribute("data-md-wrap")) {
        walk(node, items, state, counts);
        return;
      }
      items.push({ insert: window.MdSerialize.block(node, footnotes) });
    });
    flush();
  }

  /* quiet: the host asked (closing or opening another file) and expects an answer even if nothing changed. */
  function save(quiet) {
    if (saving || !canEdit) return;
    if (!dirty && !quiet) return;
    var items;
    try {
      items = collect();
    } catch (error) {
      post({ type: "saveError", message: String(error && error.message || error) });
      return;
    }
    setSaving(true);
    post({ type: "save", items: items });
  }

  /* ----- Selection ----- */

  function selectionInDoc() {
    var selection = window.getSelection();
    return selection.rangeCount > 0 && docEl.contains(selection.getRangeAt(0).commonAncestorContainer);
  }

  function rememberSelection() {
    savedRange = selectionInDoc() ? window.getSelection().getRangeAt(0).cloneRange() : null;
  }

  /* Puts the caret back where it was, or at the end of the document if it never was in it. */
  function restoreSelection() {
    docEl.focus({ preventScroll: true });
    var selection = window.getSelection();
    if (savedRange) {
      selection.removeAllRanges();
      selection.addRange(savedRange);
    } else if (!selectionInDoc()) {
      var range = document.createRange();
      range.selectNodeContents(docEl.lastElementChild || docEl);
      range.collapse(false);
      selection.removeAllRanges();
      selection.addRange(range);
    }
  }

  function selectedElement() {
    var selection = window.getSelection();
    if (!selection.rangeCount) return null;
    var node = selection.getRangeAt(0).startContainer;
    var element = node.nodeType === 1 ? node : node.parentElement;
    return element && docEl.contains(element) ? element : null;
  }

  function closestInDoc(selector) {
    var element = selectedElement();
    var found = element ? element.closest(selector) : null;
    return found && docEl.contains(found) ? found : null;
  }

  function escapeHtml(text) {
    return text.replace(/[&<>"]/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;" }[c];
    });
  }

  /* ----- Toolbar commands ----- */

  function exec(name, value) {
    document.execCommand(name, false, value === undefined ? null : value);
  }

  function command(name) {
    if (!editing) return;
    if (name === "undo" || name === "redo") {
      exec(name);
    } else {
      if (!selectionInDoc()) restoreSelection();
      switch (name) {
        case "bold": case "italic": case "strikeThrough":
        case "insertUnorderedList": case "insertOrderedList": case "insertHorizontalRule":
          exec(name);
          break;
        case "code": inlineCode(); break;
        case "link": editLink(); return;
        case "image": insertImage(); return;
        case "checklist": checklist(); break;
        case "quote": toggleBlock("blockquote"); break;
        case "codeblock": toggleBlock("pre"); break;
        case "table": insertTable(); break;
      }
    }
    updateToolbarState();
  }

  function inlineCode() {
    var code = closestInDoc("code");
    if (code && !code.closest("pre")) {
      /* Already code: turn it back into plain text. */
      var range = document.createRange();
      range.selectNode(code);
      var selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      exec("insertText", code.textContent);
      return;
    }
    var text = window.getSelection().toString() || "code";
    exec("insertHTML", "<code>" + escapeHtml(text) + "</code>​");
  }

  function toggleBlock(tag) {
    if (closestInDoc(tag)) {
      if (tag === "pre") {
        exec("formatBlock", "<p>");
        return;
      }
      var quote = closestInDoc("blockquote");
      while (quote.firstChild) quote.parentNode.insertBefore(quote.firstChild, quote);
      quote.remove();
      changed();
      return;
    }
    exec("formatBlock", "<" + tag + ">");
  }

  function checklist() {
    var item = closestInDoc("li");
    var list = item ? item.parentElement : null;
    if (!list || list.tagName !== "UL") {
      exec("insertUnorderedList");
      item = closestInDoc("li");
      list = item ? item.parentElement : null;
      if (!list) return;
    }

    var boxes = list.querySelectorAll(":scope > li > input[type=checkbox]");
    if (boxes.length) {
      boxes.forEach(function (box) { box.remove(); });
      list.classList.remove("contains-task-list");
      Array.prototype.forEach.call(list.children, function (li) { li.classList.remove("task-list-item"); });
    } else {
      list.classList.add("contains-task-list");
      Array.prototype.forEach.call(list.children, function (li) {
        if (li.tagName !== "LI") return;
        var box = document.createElement("input");
        box.type = "checkbox";
        li.classList.add("task-list-item");
        li.insertBefore(box, li.firstChild);
      });
      if (item) caretAfterBox(item);
    }
    changed();
  }

  /* A new item in a checklist gets its own box, and the caret never sits in front of one. */
  function fixTaskList() {
    var item = closestInDoc("li");
    var list = item ? item.parentElement : null;
    if (!list || !list.classList.contains("contains-task-list")) return;
    Array.prototype.forEach.call(list.children, function (li) {
      if (li.tagName !== "LI" || li.querySelector(":scope > input[type=checkbox]")) return;
      var box = document.createElement("input");
      box.type = "checkbox";
      li.classList.add("task-list-item");
      li.insertBefore(box, li.firstChild);
    });
    caretAfterBox(item);
  }

  function caretAfterBox(item) {
    var box = item.querySelector(":scope > input[type=checkbox]");
    var selection = window.getSelection();
    if (!box || !selection.isCollapsed || !selection.rangeCount) return;
    var range = selection.getRangeAt(0);
    var before = range.startContainer === item && range.startOffset <= Array.prototype.indexOf.call(item.childNodes, box);
    if (!before) return;
    var after = document.createRange();
    after.setStartAfter(box);
    after.collapse(true);
    selection.removeAllRanges();
    selection.addRange(after);
  }

  function insertTable() {
    var head = "<tr><th>Column 1</th><th>Column 2</th><th>Column 3</th></tr>";
    var row = "<tr><td><br></td><td><br></td><td><br></td></tr>";
    exec("insertHTML", "<table><thead>" + head + "</thead><tbody>" + row + row + "</tbody></table><p><br></p>");
  }

  /* Tab walks the cells of a table, and past the last one adds a row. */
  function tableTab(cell, back) {
    var cells = Array.prototype.slice.call(cell.closest("table").querySelectorAll("th, td"));
    var at = cells.indexOf(cell) + (back ? -1 : 1);
    if (at < 0) return;
    var target = cells[at];
    if (!target) {
      var last = cell.parentElement;
      var row = last.cloneNode(true);
      Array.prototype.forEach.call(row.children, function (c) { c.innerHTML = "<br>"; });
      if (last.parentElement.tagName === "THEAD") {
        var body = cell.closest("table").tBodies[0] || cell.closest("table").createTBody();
        body.appendChild(row);
      } else {
        last.after(row);
      }
      changed();
      target = row.firstElementChild;
    }
    var range = document.createRange();
    range.selectNodeContents(target);
    range.collapse(true);
    var selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
  }

  /* ----- Link and picture dialog ----- */

  var dialog = {
    form: document.getElementById("dialog"),
    title: document.getElementById("dialog-title"),
    label1: document.getElementById("dialog-label-1"),
    input1: document.getElementById("dialog-input-1"),
    label2: document.getElementById("dialog-label-2"),
    input2: document.getElementById("dialog-input-2"),
    browse: document.getElementById("dialog-browse"),
    done: null
  };

  function openDialog(title, first, second, done) {
    dialog.title.textContent = title;
    dialog.browse.hidden = !first.browse;
    dialog.label1.textContent = first.label;
    dialog.input1.value = first.value || "";
    dialog.input1.placeholder = first.placeholder || "";
    dialog.label2.textContent = second.label;
    dialog.input2.value = second.value || "";
    dialog.input2.placeholder = second.placeholder || "";
    dialog.done = done;
    dialogBackdrop.hidden = false;
    var focus = first.value ? dialog.input2 : dialog.input1;
    focus.focus();
    focus.select();
  }

  function closeDialog(accept) {
    var done = dialog.done;
    dialog.done = null;
    dialogBackdrop.hidden = true;
    restoreSelection();
    if (accept && done) done(dialog.input1.value.trim(), dialog.input2.value.trim());
    updateToolbarState();
  }

  dialog.form.addEventListener("submit", function (event) {
    event.preventDefault();
    closeDialog(true);
  });
  document.getElementById("dialog-cancel").addEventListener("click", function () { closeDialog(false); });
  dialogBackdrop.addEventListener("mousedown", function (event) {
    if (event.target === dialogBackdrop) closeDialog(false);
  });
  /* The file picker is the host's: it knows the document's folder and turns the
     chosen file into a path relative to it. */
  dialog.browse.addEventListener("click", function () { post({ type: "pickImage" }); });

  function imagePicked(path) {
    if (dialogBackdrop.hidden || dialog.browse.hidden || !path) return;
    dialog.input1.value = path;
    if (!dialog.input2.value) {
      var name = path.split("/").pop().replace(/\.[^.]+$/, "").replace(/[-_]+/g, " ");
      dialog.input2.value = name;
    }
    dialog.input2.focus();
    dialog.input2.select();
  }

  dialogBackdrop.addEventListener("keydown", function (event) {
    if (event.key === "Escape") { event.preventDefault(); closeDialog(false); }
  });

  function editLink() {
    if (!editing) return;
    if (!selectionInDoc()) restoreSelection();
    rememberSelection();
    var existing = closestInDoc("a[href]");
    var text = existing ? existing.textContent : window.getSelection().toString();

    openDialog(existing ? "Edit link" : "Insert link",
      { label: "Text", value: text, placeholder: "What the reader sees" },
      { label: "Address", value: existing ? existing.getAttribute("href") : "", placeholder: "https://example.com or other.md" },
      function (label, href) {
        if (existing) {
          if (!href) {
            /* An emptied address removes the link and keeps its text. */
            existing.replaceWith(document.createTextNode(existing.textContent));
          } else {
            existing.setAttribute("href", href);
            if (label && label !== existing.textContent) existing.textContent = label;
          }
          changed();
          return;
        }
        if (!href) return;
        if (label && label === text && text) exec("createLink", href);
        else exec("insertHTML", "<a href=\"" + escapeHtml(href) + "\">" + escapeHtml(label || href) + "</a>​");
      });
  }

  function insertImage() {
    rememberSelection();
    openDialog("Insert picture",
      { label: "File or web address", value: "", placeholder: "images/photo.png or https://…", browse: true },
      { label: "Description", value: "", placeholder: "Shown if the picture cannot load" },
      function (src, alt) {
        if (!src) return;
        exec("insertHTML", "<img src=\"" + escapeHtml(resolveMedia(src)) + "\" data-md-src=\"" + escapeHtml(src) +
          "\" alt=\"" + escapeHtml(alt) + "\">");
      });
  }

  /* ----- Toolbar state ----- */

  var stateButtons = Array.prototype.slice.call(toolbar.querySelectorAll("[data-state]"));

  function updateToolbarState() {
    if (!editing || !selectionInDoc()) return;
    stateButtons.forEach(function (button) {
      var on = false;
      try { on = document.queryCommandState(button.getAttribute("data-state")); } catch (error) { /* unsupported */ }
      button.classList.toggle("on", on);
    });
    var heading = closestInDoc("h1, h2, h3, h4");
    styleSelect.value = heading ? heading.tagName.toLowerCase() : "p";
    var flags = { code: !!closestInDoc("code") && !closestInDoc("pre"), quote: !!closestInDoc("blockquote"),
      codeblock: !!closestInDoc("pre"), link: !!closestInDoc("a[href]") };
    Object.keys(flags).forEach(function (name) {
      var button = toolbar.querySelector("[data-cmd=\"" + name + "\"]");
      if (button) button.classList.toggle("on", flags[name]);
    });
  }

  /* ----- Wiring for editing ----- */

  editButton.addEventListener("click", function () { setEditing(!editing); });
  saveButton.addEventListener("click", function () { save(); });

  /* Toolbar buttons must not take the caret away from the text they format. */
  toolbar.addEventListener("mousedown", function (event) {
    if (event.target.closest("button")) event.preventDefault();
  });
  toolbar.addEventListener("click", function (event) {
    var button = event.target.closest("[data-cmd]");
    if (button) command(button.getAttribute("data-cmd"));
  });

  styleSelect.addEventListener("mousedown", rememberSelection);
  styleSelect.addEventListener("focus", function () { if (selectionInDoc()) rememberSelection(); });
  styleSelect.addEventListener("change", function () {
    restoreSelection();
    exec("formatBlock", "<" + styleSelect.value + ">");
    updateToolbarState();
  });

  docEl.addEventListener("input", function () {
    if (editing) changed();
  });

  /* Pasting keeps the words, not the formatting of whatever page they came from. */
  docEl.addEventListener("paste", function (event) {
    if (!editing) return;
    event.preventDefault();
    var text = event.clipboardData ? event.clipboardData.getData("text/plain") : "";
    if (text) exec("insertText", text.replace(/\r\n?/g, "\n"));
  });

  docEl.addEventListener("drop", function (event) {
    if (editing) event.preventDefault(); /* a dropped file opens instead of landing in the text */
  });

  docEl.addEventListener("keydown", function (event) {
    if (!editing) return;
    if (event.key === "Enter" && !event.shiftKey) {
      /* Enter on an empty checklist item ends the list, as it does in any other list;
         the box alone would otherwise count as content and keep the list going. */
      var task = closestInDoc("li.task-list-item");
      if (task && !task.textContent.trim()) {
        event.preventDefault();
        var box = task.querySelector(":scope > input[type=checkbox]");
        if (box) box.remove();
        task.classList.remove("task-list-item");
        exec("insertUnorderedList");
      }
      return;
    }
    if (event.key !== "Tab") return;
    var cell = closestInDoc("td, th");
    if (cell) {
      event.preventDefault();
      tableTab(cell, event.shiftKey);
    } else if (closestInDoc("li")) {
      event.preventDefault();
      exec(event.shiftKey ? "outdent" : "indent");
    }
  });

  /* A task box only changes while editing, and then it is an edit like any other. */
  docEl.addEventListener("click", function (event) {
    var box = event.target;
    if (box.tagName === "INPUT" && box.type === "checkbox" && !editing) event.preventDefault();
  });
  docEl.addEventListener("change", function (event) {
    var box = event.target;
    if (!editing || box.tagName !== "INPUT" || box.type !== "checkbox") return;
    if (box.checked) box.setAttribute("checked", "");
    else box.removeAttribute("checked");
    changed();
  });

  var stateQueued = false;
  document.addEventListener("selectionchange", function () {
    if (!editing || stateQueued) return;
    stateQueued = true;
    requestAnimationFrame(function () {
      stateQueued = false;
      updateToolbarState();
    });
  });

  /* ---------- Wiring ---------- */

  document.getElementById("btn-toc").addEventListener("click", function () {
    setTocVisible(document.body.classList.contains("no-toc"));
  });
  document.getElementById("btn-open").addEventListener("click", function () {
    post({ type: "open" });
  });
  themeButton.addEventListener("click", cycleTheme);
  document.getElementById("btn-find").addEventListener("click", openFind);
  document.getElementById("find-next").addEventListener("click", function () { step(1); });
  document.getElementById("find-prev").addEventListener("click", function () { step(-1); });
  document.getElementById("find-close").addEventListener("click", closeFind);

  var findTimer = 0;
  findInput.addEventListener("input", function () {
    clearTimeout(findTimer);
    findTimer = setTimeout(function () { newSearch(findInput.value); }, 120);
  });

  findInput.addEventListener("keydown", function (event) {
    if (event.key === "Enter") {
      event.preventDefault();
      step(event.shiftKey ? -1 : 1);
    } else if (event.key === "Escape") {
      event.preventDefault();
      closeFind();
    }
  });

  docEl.addEventListener("click", function (event) {
    var link = event.target.closest ? event.target.closest("a[href]") : null;
    if (!link) return;
    event.preventDefault();
    /* While editing, a click puts the caret in the link text; Ctrl+click still follows it. */
    if (editing && !(event.ctrlKey || event.metaKey)) return;

    var href = link.getAttribute("href");
    if (!href) return;

    if (href.charAt(0) === "#") {
      var target = null;
      try {
        target = document.getElementById(decodeURIComponent(href.slice(1)));
      } catch (error) {
        target = document.getElementById(href.slice(1));
      }
      if (target) scrollToElement(target);
    } else if (SCHEME.test(href)) {
      post({ type: "external", url: href });
    } else {
      post({ type: "openPath", path: href });
    }
  });

  document.addEventListener("keydown", function (event) {
    if (!dialogBackdrop.hidden) return; /* the dialog handles its own keys */
    var ctrl = event.ctrlKey || event.metaKey;
    var key = event.key.toLowerCase();

    if (ctrl && key === "e") { event.preventDefault(); setEditing(!editing); }
    else if (ctrl && key === "s") { event.preventDefault(); save(); }
    else if (ctrl && key === "k" && editing) { event.preventDefault(); editLink(); }
    else if (ctrl && key === "f") { event.preventDefault(); openFind(); }
    else if (ctrl && key === "o") { event.preventDefault(); post({ type: "open" }); }
    /* While editing, Ctrl+B is bold, as in every editor; the contents button still works. */
    else if (ctrl && key === "b" && editing) { event.preventDefault(); command("bold"); }
    else if (ctrl && key === "b") { event.preventDefault(); setTocVisible(document.body.classList.contains("no-toc")); }
    else if (ctrl && key === "d") { event.preventDefault(); cycleTheme(); }
    else if (event.key === "F3") { event.preventDefault(); step(event.shiftKey ? -1 : 1); }
    else if (event.key === "Escape" && !findBar.hidden) { event.preventDefault(); closeFind(); }
  });

  var ticking = false;
  scroller.addEventListener("scroll", function () {
    if (ticking) return;
    ticking = true;
    requestAnimationFrame(function () {
      ticking = false;
      updateActiveHeading();
    });
  }, { passive: true });

  /* Images finishing, the window resizing and the sidebar opening all move the
     headings; one observer covers the lot. */
  if (window.ResizeObserver) {
    new ResizeObserver(scheduleRemeasure).observe(docEl);
  } else {
    window.addEventListener("resize", scheduleRemeasure);
  }

  window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", function () {
    if (theme === "system") applyTheme("system");
  });

  if (host) {
    host.addEventListener("message", function (event) {
      var message = event.data;
      if (!message || !message.type) return;

      if (message.type === "init") {
        applyTheme(message.theme || "system");
        document.body.classList.toggle("no-toc", message.tocVisible === false);
        if (versionEl && message.version) versionEl.textContent = "MdViewer " + message.version;
      } else if (message.type === "document") {
        render(message);
      } else if (message.type === "error") {
        showError(message.message || "Unknown error");
      } else if (message.type === "requestSave") {
        save(true);
      } else if (message.type === "imagePicked") {
        imagePicked(message.path);
      } else if (message.type === "saveFailed") {
        setSaving(false);
      } else if (message.type === "diskChanged") {
        diskChanged = true;
        updateDirtyNote();
      }
    });
  }

  document.body.classList.add("empty");
  scroller.focus({ preventScroll: true });
  post({ type: "ready" });
})();
