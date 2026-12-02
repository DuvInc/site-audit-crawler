# What the crawl stores about a link

One row per link in the `links` view (see [storage.md](storage.md) for how they are packed). Two fields need a definition.

## `position`

Where the link sits in the page. The nearest ancestor decides.

| Value | The link is in |
| --- | --- |
| `nav`, `header`, `footer`, `aside` | that landmark element |
| `overlay` | a `<dialog>`, an element with `role="dialog"` or `role="alertdialog"`, `aria-modal="true"`, the `hidden` or `popover` attribute, or a `<template>`: interface the visitor has to open, not content |
| `content` | anywhere else |
| `head` | the head: canonical, hreflang, stylesheets, scripts, the Open Graph image |

Every rule reads `position = 'content'` to mean "a link an editor put in the text" (`links_no_contextual_inlinks`, `links_single_anchor`, the external-link count, the AI link proposals), so a value other than `content` takes a link out of them. `overlay` is a new value rather than a reuse of `aside`: an aside is a landmark of the page's own content (related links, a sidebar), a dialog or a hidden panel is not, and a query that wants "everything that is not content" reads `position <> 'content'`. Links of an older crawl keep the position they were stored with; a crawl made before this value counts a dialog's links as `content`.

Nearest ancestor: a `<dialog>` inside a `<header>` is `overlay`, a `<nav>` inside a `<dialog>` is `nav`. Both are outside the content either way.

## `link_only`

Set on image links (`type = 'image'`). `1` when the image sits in an `<a href>` that has no other accessible name: no text, no `aria-label`, `aria-labelledby` or `title`, and no other image in the link with an alt text. `0` otherwise, and for an image in no link. Older crawls read `NULL`.

`image_missing_alt_text` reads it: an empty `alt=""` is a defect only when `link_only = 1`, because the link then has no name. On any other image it is the right markup for a decorative image ([thresholds.md](thresholds.md)).
