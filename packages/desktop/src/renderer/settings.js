// The settings window's own script. No imports, copied next to the HTML like prompt.js, so
// `script-src 'self'` is satisfied by a real file on disk.
//
// It draws the view the main process sends and reports what was typed. It decides nothing: every
// value is checked again by `readRequest` in settingsSpec.ts, and every write is made there. It
// never receives a stored key, only whether one is set.
(function () {
  var bridge = window.__settings__;
  var $ = function (id) {
    return document.getElementById(id);
  };

  /** Text only, never HTML: a value comes from a settings file someone may have edited by hand. */
  function text(el, value) {
    el.textContent = value == null ? '' : String(value);
  }

  function role(form, name) {
    return form.querySelector('[data-role="' + name + '"]');
  }

  var forms = { foundry: $('foundry'), openai: $('openai') };
  var openAIShown = false;
  /** The opening of the window last moved to, so a redraw does not move the user. */
  var lastOpened = -1;
  /** Kept in step with EDITOR_PRESETS in editorCommand.ts (a test compares them). */
  var EDITOR_PRESETS = ['code -g {path}:{line}', 'subl {path}:{line}', 'idea --line {line} {path}'];

  function showSection(id) {
    Array.prototype.forEach.call(document.querySelectorAll('main > section'), function (section) {
      section.hidden = section.getAttribute('data-section') !== id;
    });
    Array.prototype.forEach.call(document.querySelectorAll('.nav-item'), function (item) {
      var on = item.getAttribute('data-section') === id;
      item.classList.toggle('on', on);
      if (on) item.setAttribute('aria-current', 'page');
      else item.removeAttribute('aria-current');
    });
    Array.prototype.forEach.call(document.querySelectorAll('[data-notice]'), function (el) {
      el.hidden = true;
    });
  }

  function setSwitch(id, on) {
    var el = $(id);
    el.setAttribute('aria-checked', on ? 'true' : 'false');
    el.disabled = false;
  }

  function drawRules(approvals) {
    var list = $('rules');
    var empty = $('rules-empty');
    while (list.firstChild) list.removeChild(list.firstChild);
    if (approvals.rules === null) {
      text($('rules-sub'), 'Saved from Always allow on an approval, for one project at a time.');
      text(empty, 'Open Settings from a window with a project open to see its commands.');
      empty.hidden = false;
      return;
    }
    text($('rules-sub'), approvals.project
        ? 'Saved from Always allow on an approval. These apply to this project, \u201c' + approvals.project + '\u201d, only.'
        : 'Saved from Always allow on an approval. These apply to this project only.');
    empty.hidden = approvals.rules.length > 0;
    text(empty, 'None yet. Choose Always allow on a command\u2019s approval to add one.');
    approvals.rules.forEach(function (rule) {
      var li = document.createElement('li');
      var cmd = document.createElement('span');
      cmd.className = 'cmd';
      text(cmd, rule.anyArgs ? rule.command + ' *' : rule.command);
      var right = document.createElement('span');
      var scope = document.createElement('span');
      scope.className = 'scope';
      text(scope, rule.anyArgs ? 'exact prefix' : 'exact');
      var remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'link';
      text(remove, 'Remove');
      remove.setAttribute('aria-label', 'Remove ' + (rule.anyArgs ? rule.command + ' *' : rule.command));
      remove.addEventListener('click', function () {
        remove.disabled = true;
        bridge.send({ type: 'removeRule', rule: { command: rule.command, anyArgs: rule.anyArgs } });
      });
      right.appendChild(scope);
      right.appendChild(remove);
      li.appendChild(cmd);
      li.appendChild(right);
      list.appendChild(li);
    });
  }

  function drawNotice(section, message, ok) {
    var el = document.querySelector('[data-notice="' + section + '"]');
    el.className = 'notice-line ' + (ok ? 'ok' : 'fail');
    text(el, message);
    el.hidden = false;
  }

  function showOpenAI(show) {
    openAIShown = show;
    forms.openai.hidden = !show;
    $('openai-closed').hidden = show;
  }

  function setBusy(form, busy) {
    role(form, 'save').disabled = busy;
    role(form, 'test').disabled = busy;
  }

  function drawKey(form, state, keychain) {
    var input = form.elements.namedItem('key');
    var pill = role(form, 'pill');
    var clear = role(form, 'clear');
    var notice = role(form, 'no-keychain');
    input.value = '';
    pill.className = 'pill';
    notice.hidden = true;

    if (!keychain) {
      text(pill, 'Keychain unavailable');
      pill.classList.add('warn');
      input.disabled = true;
      input.placeholder = 'Cannot be stored on this machine';
      clear.hidden = state !== 'set';
      notice.hidden = false;
      text(
        notice,
        'This machine has no keychain, so a key cannot be stored safely, and M.I.T.R.A.M will not write it to a file in the clear. ' +
          'Install and start one (gnome-keyring or KWallet), then restart the app.',
      );
      return;
    }

    input.disabled = false;
    if (state === 'set') {
      text(pill, 'Saved in your keychain');
      pill.classList.add('ok');
      input.placeholder = 'Paste a key to replace the saved one';
      clear.hidden = false;
    } else {
      text(pill, 'Not set');
      input.placeholder = 'Paste a key';
      clear.hidden = true;
    }
  }

  function clearMessages(form) {
    role(form, 'problem').hidden = true;
  }

  function drawView(view) {
    $('welcome').hidden = !view.firstRun;
    $('foot').hidden = !view.keychain;

    var f = forms.foundry.elements;
    f.namedItem('endpoint').value = view.foundry.endpoint;
    f.namedItem('model').value = view.foundry.model;
    drawKey(forms.foundry, view.foundry.key, view.keychain);

    var o = forms.openai.elements;
    o.namedItem('endpoint').value = view.openai.endpoint;
    o.namedItem('models').value = view.openai.models;
    o.namedItem('apiVersion').value = view.openai.apiVersion;
    drawKey(forms.openai, view.openai.key, view.keychain);
    if (view.openai.endpoint || view.openai.key === 'set' || view.focus === 'openai') showOpenAI(true);
    else if (!openAIShown) showOpenAI(false);

    clearMessages(forms.foundry);
    clearMessages(forms.openai);

    setSwitch('agenticMode', view.approvals.agenticMode);
    setSwitch('autoApproveAll', view.approvals.autoApproveAll);
    setSwitch('notifications', view.notifications);
    drawRules(view.approvals);
    var editor = $('editor-command');
    // Not while the user is typing in it: a redraw on focus would throw their edit away.
    if (document.activeElement !== editor) editor.value = view.editor.command;

    if (view.opened === lastOpened) return;
    lastOpened = view.opened;
    showSection(view.section || 'providers');

    if (view.focus) {
      var key = forms[view.focus].elements.namedItem('key');
      if (!key.disabled) key.focus();
    } else if (view.firstRun) {
      f.namedItem('endpoint').focus();
    }
  }

  function drawResult(result) {
    var form = forms[result.provider];
    var box = role(form, 'result');
    box.className = 'result ' + result.state;
    text(role(form, 'result-title'), result.title);
    text(role(form, 'result-detail'), result.detail);
    box.hidden = false;
    setBusy(form, result.state === 'testing');
  }

  function drawProblem(provider, problem) {
    var form = forms[provider];
    var el = role(form, 'problem');
    text(el, problem);
    el.hidden = false;
    setBusy(form, false);
  }

  function save(provider) {
    var form = forms[provider];
    var e = form.elements;
    clearMessages(form);
    role(form, 'result').hidden = true;
    var request = { type: 'save', provider: provider, endpoint: e.namedItem('endpoint').value, key: e.namedItem('key').value };
    if (provider === 'foundry') {
      request.model = e.namedItem('model').value;
    } else {
      request.models = e.namedItem('models').value;
      request.apiVersion = e.namedItem('apiVersion').value;
    }
    bridge.send(request);
  }

  Object.keys(forms).forEach(function (provider) {
    var form = forms[provider];
    form.addEventListener('submit', function (event) {
      event.preventDefault();
      save(provider);
    });
    role(form, 'test').addEventListener('click', function () {
      clearMessages(form);
      bridge.send({ type: 'test', provider: provider });
    });
    role(form, 'clear').addEventListener('click', function () {
      bridge.send({ type: 'clearKey', provider: provider });
    });
  });

  $('openai-add').addEventListener('click', function () {
    showOpenAI(true);
    forms.openai.elements.namedItem('endpoint').focus();
  });
  $('open-file').addEventListener('click', function () {
    bridge.send({ type: 'openFile' });
  });
  document.addEventListener('keydown', function (event) {
    if (event.key === 'Escape') window.close();
  });

  Array.prototype.forEach.call(document.querySelectorAll('.nav-item'), function (item) {
    item.addEventListener('click', function () {
      showSection(item.getAttribute('data-section'));
    });
  });
  Array.prototype.forEach.call(document.querySelectorAll('[data-toggle]'), function (el) {
    el.addEventListener('click', function () {
      // Disabled until the view comes back, so the switch shows what was saved, not what was clicked.
      el.disabled = true;
      bridge.send({ type: 'setToggle', key: el.getAttribute('data-toggle'), value: el.getAttribute('aria-checked') !== 'true' });
    });
  });
  EDITOR_PRESETS.forEach(function (preset) {
    var chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'chip';
    text(chip, preset);
    chip.addEventListener('click', function () {
      $('editor-command').value = preset;
      $('editor-command').focus();
    });
    $('editor-presets').appendChild(chip);
  });
  $('editor').addEventListener('submit', function (event) {
    event.preventDefault();
    bridge.send({ type: 'saveEditor', command: $('editor-command').value });
  });

  bridge.receive(function (message) {
    if (message.type === 'view') drawView(message.view);
    else if (message.type === 'result') drawResult(message.result);
    else if (message.type === 'problem') drawProblem(message.provider, message.problem);
    else if (message.type === 'notice') {
      // A refused save leaves the switches where the file says they are.
      Array.prototype.forEach.call(document.querySelectorAll('[data-toggle]'), function (el) {
        el.disabled = false;
      });
      drawNotice(message.section, message.text, message.ok);
    }
  });
  bridge.ready();
})();
