#!/bin/bash

# Replaces electron-builder's default postrm (app-builder-lib/templates/linux/after-remove.tpl).
# `deb.afterRemove` substitutes a script rather than appending to one, so the link removal the
# default did is kept here, and the AppArmor profile is unloaded alongside it.
#
# electron-builder expands a dollar-brace macro anywhere in this file and fails the build on one
# it does not know, so only `executable` appears in that form below. Shell variables are written
# bare, without braces, for the same reason.

# Delete the link to the binary
if type update-alternatives >/dev/null 2>&1; then
    update-alternatives --remove '${executable}' '/usr/bin/${executable}'
else
    rm -f '/usr/bin/${executable}'
fi

# Unload the AppArmor profile. dpkg deletes the file itself, since it is packaged, but the kernel
# keeps a loaded profile until it is told otherwise — and one naming a binary that is gone would
# outlive the package. Unload before the file disappears: `-R` reads the profile to know what to
# remove, so it is useless afterwards.
#
# Guarded at every step, and never fatal: a failure here must not leave the package half-removed.
if [ -x /usr/sbin/apparmor_parser ] && [ -f '/etc/apparmor.d/${executable}' ]; then
    /usr/sbin/apparmor_parser -R '/etc/apparmor.d/${executable}' 2>/dev/null || true
fi
