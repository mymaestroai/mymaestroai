#!/usr/bin/env python3
"""A small GTK3 form for checking `roomctl elements`: Name, Secret (password), Agree, Save. Save writes /room/out/form.txt."""
import os
import gi
gi.require_version("Gtk", "3.0")
from gi.repository import Gtk

OUT = "/room/out/form.txt"

win = Gtk.Window(title="Form")
win.set_default_size(420, 260)
win.set_position(Gtk.WindowPosition.CENTER)
win.connect("destroy", Gtk.main_quit)
grid = Gtk.Grid(row_spacing=10, column_spacing=10, margin=16)
win.add(grid)

name_label = Gtk.Label(label="Name", xalign=0)
name = Gtk.Entry()
secret_label = Gtk.Label(label="Secret", xalign=0)
secret = Gtk.Entry()
secret.set_visibility(False)
agree = Gtk.CheckButton(label="Agree")
save = Gtk.Button(label="Save")
for lbl, ent in ((name_label, name), (secret_label, secret)):
    lbl.set_mnemonic_widget(ent)
name.get_accessible().set_name("Name")
secret.get_accessible().set_name("Secret")
grid.attach(name_label, 0, 0, 1, 1)
grid.attach(name, 1, 0, 1, 1)
grid.attach(secret_label, 0, 1, 1, 1)
grid.attach(secret, 1, 1, 1, 1)
grid.attach(agree, 1, 2, 1, 1)
grid.attach(save, 1, 3, 1, 1)


def on_save(_b):
    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    with open(OUT, "w") as f:
        f.write("name=%s\nagree=%s\n" % (name.get_text(), "yes" if agree.get_active() else "no"))


save.connect("clicked", on_save)
win.show_all()
Gtk.main()
