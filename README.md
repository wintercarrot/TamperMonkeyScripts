# 🐒 TamperMonkey Scripts

A small collection of userscripts that make everyday websites a little nicer.

| Script | Site | What it does |
|---|---|---|
| [AliExpress Wishlist+](aliexpress-wishlist-plus.user.js) | aliexpress.com / .us / .ru | Loads your whole wishlist at once. Adds sorting and filtering, hides items that are already in one of your lists, lets you select many items to move together, and tracks price drops. |
| [YouTube Playlist Mover](youtube-playlist-mover.user.js) | youtube.com | Creates a new playlist and moves or copies every video from another playlist into it. |
| [YouTube Watch Later Grouper](youtube-watch-later-grouper.user.js) | youtube.com | Groups your Watch Later videos by topic (using a **local** Ollama model), by channel or by age. |

## Installation

1. Install [Tampermonkey](https://www.tampermonkey.net/) (or Violentmonkey) in your browser.
2. Open the `.user.js` file you want and click **Raw**. Tampermonkey will offer to install it.
3. Visit the matching site. The script's controls appear on the page.

## Notes per script

### AliExpress Wishlist+
- Open your wishlist (`/p/wish-manage/`).
- Your lists and settings are saved only in Tampermonkey's local storage.

### YouTube Playlist Mover
- You must be signed in to YouTube. It uses YouTube's own internal API with your current session, and nothing is sent anywhere else.
- It sends 50 edits per request, with short pauses between requests, to avoid hitting rate limits.

### YouTube Watch Later Grouper
- Grouping by topic needs [Ollama](https://ollama.com) running on your machine:
  ```sh
  OLLAMA_ORIGINS="*" ollama serve
  ```
- It picks a suitable installed model automatically. Grouping by channel or by age works without Ollama.
- Requests only go to `localhost` / `127.0.0.1`.

## Privacy

None of these scripts collect, log or send your data to third parties. Everything stays in your browser or on your own machine.

## License

[MIT](LICENSE)
