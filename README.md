# Starkit Reroll Manager Testing branch
⚠️This is the branch i test on. may not be stable and updates frequently. so like... dont use it unless you want notifs everytime you open sillytavern⚠️

A SillyTavern extension that keeps the versions of a reply that would otherwise be lost: rerolls, regenerations, swipes, and the text a message had before you edited it. Each reply gets a small menu button in its bottom left corner, under the message text, that lists its saved versions. Click one and it replaces what the message shows. A star button stars the version on screen, and Compose mode lets you write your own version while pasting in paragraphs or sentences from the saved ones.

## Installing

In SillyTavern open Extensions, choose "Install extension", and paste this link:

https://github.com/aware-maybe/Starkit-reroll-Manager

It is also listed in the Starkit Hangar (https://github.com/aware-maybe/Starkit-Hangar), which can install and update it for you.

## Saving

There are two modes, switched in the extension's settings. "Save all", the default, saves every reroll, regeneration and swipe of a reply as it happens, and starred versions sit at the top of the list. When you open a chat in this mode, any reply that already has several swipes has them saved as well. "Save only starred" saves nothing unless you star it: tap the star on a message to keep the version it shows. The versions you pass by in this mode still show in the menu, marked "Not saved", until you reload, so you can star one you regenerated away from. Unstarring a version in this mode takes it back off the saved list.

Saved versions are stored in the chat file itself (in its metadata, under `starkit_rerolls`), not inside the messages, so deleting a message does not delete them. They are linked to the message's number by default, so if you delete message 12 and a new reply takes its place, message 12's menu still lists the old versions. You can switch "Saved versions belong to" to "Whole chat" to have every message's menu list all of the chat's saved versions, grouped by message number, and any of them can be put on the message you opened the menu from. The button in the menu's header switches between the two views for that one menu without changing the setting.

When you put a saved version on a message, the text the message had a moment before is saved first, so nothing is lost by switching back and forth. The version replaces the swipe the message is currently showing.

## Where the buttons go

Two dropdowns in the settings choose where the saved versions button and the star button sit on each reply: bottom left or bottom right (a small row under the message text), top left (under the avatar, or before the name if avatars are hidden), or top right (among SillyTavern's own message buttons, which some themes only show when you hover over the message). The versions button starts at the bottom left and the star starts at the top right. Both can share a corner, and the star then sits next to the versions button.

## The menu

Each saved version shows its first few lines, what it was (a reroll, a swipe, a composed version and so on), how long ago it was saved and how long it is. Click the text to put it on the message, the arrow to read it in full, the star to star or unstar it, and the bin to delete it. A starred version takes a second tap to delete. "Clear unstarred" at the bottom removes every unstarred version of that message, or of the whole chat when the menu shows the whole chat. The settings panel has a "Browse versions" button that opens the whole chat's list from anywhere, and a count of what this chat has saved.

## Compose mode

Open it from the menu's Compose button. The left side is an editor holding the message's current text; the right side lists the saved versions as chips across the top. Pick one and it is shown split into paragraphs, or into sentences if you switch the split, each with a plus button that inserts that piece where your cursor is, with spacing added around it. You can also select any part of the text on the right and press "Insert selected", or press "Insert all" for the whole version. Undo steps back through your inserts and typing, and "Start over" reloads the message's text.

"Use as message" puts your version on the message and saves it to the list; "Save to list" saves it without touching the message. Closing compose mode keeps your draft for that message for as long as the browser tab stays open, so you can look at the chat and come back to it.

## Look

This extension is part of the Starkit family and has three looks. Space Age, the default, is a retro '72 style with sunset stripes. Cosmic Arcade is neon mint, magenta and yellow on near-black, with pixel titles and a blinking cursor, buttons that press into hard drop shadows, and faint CRT scanlines. Both use fonts bundled in `fonts/` so they work offline (Righteous, Space Mono, Silkscreen and Space Grotesk, all under the SIL Open Font License, see `fonts/OFL.txt`). Classic follows your SillyTavern theme. There are two Look dropdowns at the bottom of this extension's settings, one for its settings panel and one for everything outside it (the menu, Compose mode and the message buttons). These dropdowns change this extension only; the Starkit Hangar has the same two dropdowns for the whole family, and changing them there replaces the choice made here. The choice is saved in `extensionSettings.starkit.ships.srm`.

## Files

`index.js` holds the logic and the markup, `style.css` holds both looks, and `fonts/` holds the bundled fonts. The extension uses only `SillyTavern.getContext()` and SillyTavern's own events, so it does not depend on the folder it is installed into.
