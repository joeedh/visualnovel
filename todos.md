[ ]: DEFERRED: have a tour keep a record of what the author actually did while it ran
     — which step they were on, what they ran instead, where it diverged — and let them
[ ]: The asset pane should show more detailed errors similar to how the page pane does.
[ ]: A fully refused Delete in the Gen Graph pane still records an empty "Delete selected
     nodes" undo step and shows a green notice beside the refusal. `endCheckpoint`
     (`packages/commands/src/stack.ts`) should record nothing when no command ran.
[ ]: The dropdown glyph is dark grey on the app's dark background. Set `dropbox.GlyphColor`
     in `apps/desktop/renderer/pathux/app/theme.ts`.
[ ]: The little flashing animation for 'working' to signal the model is running is not working.
[ ]: when the user opens an old thread the message at the bottom informing them the agent hasn't read it 
     should mention they may press 'continue' above.
	 