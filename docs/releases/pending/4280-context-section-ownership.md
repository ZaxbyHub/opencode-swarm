# Preserve user notes in the swarm context

Refreshing Agent Activity or Available Skills now updates only its generated
section in `.swarm/context.md`. Notes beside generated sections, headings with
similar names, and examples inside fenced code blocks are preserved.

Recognizable older activity tables and skills lists are updated in place.
Older skills lists that contain only bare names look like user-authored lists,
so the first refresh keeps them and appends a marked Available Skills section.

When clients share a context file, update both to the same version. An older
client can remove a new ownership marker, which may leave a duplicate generated
section after the newer client refreshes it.
