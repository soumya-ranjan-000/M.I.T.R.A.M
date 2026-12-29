// The prompt window's own script. Plain ES5-ish DOM code with no imports, so it is copied next to
// the HTML rather than bundled — `script-src 'self'` is satisfied by a real file on disk.
//
// It draws what the spec says and sends back a reply. It decides nothing: which question is
// asked, what counts as a valid answer, and what a choice means all live in the main process (see
// promptSpec.ts), because this is the untrusted side of the boundary.
(function () {
  var bridge = window.__prompt__;

  var titleEl = document.getElementById('title');
  var promptEl = document.getElementById('prompt');
  var fieldEl = document.getElementById('field');
  var problemEl = document.getElementById('problem');
  var choicesEl = document.getElementById('choices');
  var okEl = document.getElementById('ok');
  var cancelEl = document.getElementById('cancel');

  /** 'input' or 'pick', once the spec arrives. */
  var kind = null;
  /** Which row is highlighted, for a pick. */
  var selected = 0;
  var rows = [];

  /**
   * Everything user-supplied goes in as `textContent`, never as HTML.
   *
   * Labels here come from an MCP preset, a server's own name, or a model's output. Assigning one
   * to `innerHTML` would make a `<script>` in a server name execute inside the window that asks
   * for API keys — so the page is static markup and only ever has text put into it.
   */
  function text(el, value) {
    el.textContent = value == null ? '' : String(value);
  }

  function cancel() {
    bridge.send({ kind: 'cancel' });
  }

  function submit() {
    if (kind === 'input') {
      bridge.send({ kind: 'submit', value: fieldEl.value });
    } else if (rows.length > 0) {
      // An index, never an id: the main process looks the item up in its own array, so this
      // window cannot name a choice the user was not shown. See `chosen` in promptSpec.ts.
      bridge.send({ kind: 'choose', index: selected });
    }
  }

  function highlight(next) {
    if (rows.length === 0) return;
    // Wraps at both ends, as a native list does.
    selected = (next + rows.length) % rows.length;
    for (var i = 0; i < rows.length; i++) {
      rows[i].setAttribute('aria-selected', i === selected ? 'true' : 'false');
    }
    rows[selected].scrollIntoView({ block: 'nearest' });
  }

  function drawChoices(choices) {
    rows = [];
    for (var i = 0; i < choices.length; i++) {
      var choice = choices[i];
      var li = document.createElement('li');
      li.setAttribute('role', 'option');

      var label = document.createElement('span');
      label.className = 'label';
      text(label, choice.label);
      li.appendChild(label);

      if (choice.description) {
        var description = document.createElement('span');
        description.className = 'description';
        text(description, choice.description);
        li.appendChild(description);
      }
      if (choice.detail) {
        var detail = document.createElement('span');
        detail.className = 'detail';
        text(detail, choice.detail);
        li.appendChild(detail);
      }

      // Captured per row: `i` is function-scoped here, so reading it in the handler would give
      // every row the last index.
      (function (index) {
        li.addEventListener('click', function () {
          highlight(index);
          submit();
        });
      })(i);

      choicesEl.appendChild(li);
      rows.push(li);
    }
    highlight(0);
  }

  function draw(spec) {
    kind = spec.kind;
    text(titleEl, spec.title);
    document.title = spec.title;

    if (spec.prompt) {
      text(promptEl, spec.prompt);
      promptEl.hidden = false;
    }

    if (spec.kind === 'input') {
      fieldEl.hidden = false;
      fieldEl.type = spec.password ? 'password' : 'text';
      fieldEl.value = spec.value || '';
      if (spec.placeholder) fieldEl.placeholder = spec.placeholder;
      fieldEl.focus();
      // Selected rather than left with the caret at the end: a prefilled value is usually there
      // to be replaced, and this is what a native input dialog does.
      fieldEl.select();
    } else {
      choicesEl.hidden = false;
      if (spec.placeholder) {
        text(promptEl, spec.placeholder);
        promptEl.hidden = false;
      }
      drawChoices(spec.choices || []);
      // The list takes the keys, so arrows and Enter work without a click first.
      choicesEl.focus();
    }
  }

  bridge.receive(function (message) {
    if (message.type === 'spec') {
      draw(message.spec);
      return;
    }
    if (message.type === 'problem') {
      // The value was rejected by the flow's own rule, so the window stays open and says why.
      text(problemEl, message.problem);
      problemEl.hidden = false;
      fieldEl.focus();
      fieldEl.select();
    }
  });

  okEl.addEventListener('click', submit);
  cancelEl.addEventListener('click', cancel);

  document.addEventListener('keydown', function (event) {
    if (event.key === 'Escape') {
      event.preventDefault();
      cancel();
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      submit();
      return;
    }
    if (kind !== 'pick') return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      highlight(selected + 1);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      highlight(selected - 1);
    } else if (event.key === 'Home') {
      event.preventDefault();
      highlight(0);
    } else if (event.key === 'End') {
      event.preventDefault();
      highlight(rows.length - 1);
    }
  });

  // Last: the main process holds the spec until the window says it can draw, so nothing is sent
  // into a page whose scripts have not run.
  bridge.ready();
})();
