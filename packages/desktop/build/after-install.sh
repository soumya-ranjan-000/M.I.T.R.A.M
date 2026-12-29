#!/bin/bash

# Replaces electron-builder's default postinst (app-builder-lib/templates/linux/after-install.tpl).
# `deb.afterInstall` substitutes a script rather than appending to one, so everything the default
# did is kept here, and the AppArmor handling is added.
#
# electron-builder expands a dollar-brace macro anywhere in this file and fails the build on one
# it does not know, so only `executable` and `sanitizedProductName` appear in that form below.
# Shell variables are written bare, without braces, for the same reason.

if type update-alternatives 2>/dev/null >&1; then
    # Remove previous link if it doesn't use update-alternatives
    if [ -L '/usr/bin/${executable}' -a -e '/usr/bin/${executable}' -a "`readlink '/usr/bin/${executable}'`" != '/etc/alternatives/${executable}' ]; then
        rm -f '/usr/bin/${executable}'
    fi
    update-alternatives --install '/usr/bin/${executable}' '${executable}' '/opt/${sanitizedProductName}/${executable}' 100 || ln -sf '/opt/${sanitizedProductName}/${executable}' '/usr/bin/${executable}'
else
    ln -sf '/opt/${sanitizedProductName}/${executable}' '/usr/bin/${executable}'
fi

# Ubuntu 23.10 and later stop an unconfined program from creating a user namespace, which
# Chromium's sandbox needs. The profile grants that one permission and confines nothing else.
# Failure is not fatal: distributions without AppArmor do not restrict user namespaces either,
# and the sandbox choice below copes with the case where it could not be loaded.
APPARMOR_LOADED=no
if [ -x /usr/sbin/apparmor_parser ] && [ -f '/etc/apparmor.d/${executable}' ]; then
    if /usr/sbin/apparmor_parser -r -T -W '/etc/apparmor.d/${executable}' 2>/dev/null; then
        APPARMOR_LOADED=yes
    fi
fi

# Which sandbox the app can use.
#
# The default template asked only whether this kernel has user namespaces, and that question is no
# longer enough: on Ubuntu 24.04 `unshare` succeeds here — postinst runs as root — while the same
# call is denied at runtime for an unconfined program. Chromium then falls back to the setuid
# helper, finds it is not setuid, and aborts before any window appears. So the middle branch asks
# whether user namespaces will really be available to the app, not just to this script.
if ! { [[ -L /proc/self/ns/user ]] && unshare --user true; }; then
    # No user namespaces at all: the setuid helper is the only sandbox left.
    chmod 4755 '/opt/${sanitizedProductName}/chrome-sandbox' || true
elif [ "$APPARMOR_LOADED" = no ] && [ "`cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>/dev/null`" = 1 ]; then
    # Restricted, and the profile that would have lifted the restriction did not load.
    chmod 4755 '/opt/${sanitizedProductName}/chrome-sandbox' || true
else
    chmod 0755 '/opt/${sanitizedProductName}/chrome-sandbox' || true
fi

if hash update-mime-database 2>/dev/null; then
    update-mime-database /usr/share/mime || true
fi

if hash update-desktop-database 2>/dev/null; then
    update-desktop-database /usr/share/applications || true
fi
