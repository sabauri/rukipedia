"""Build the small starter catalog from the Russian Wikipedia Action API."""
import argparse
import gzip
import json
import re
import time
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode, urlparse
from urllib.request import Request, urlopen

ROOT = Path(__file__).resolve().parent
API = "https://ru.wikipedia.org/w/api.php"
USER_AGENT = "Rukipedia/2.0 (https://github.com/sabauri/rukipedia)"


def request_pages(topic, offset):
    params = {
        "action": "query", "format": "json", "formatversion": 2, "maxlag": 5,
        "generator": "search", "gsrnamespace": 0, "gsrlimit": 20,
        "gsrsearch": "articletopic:" + topic["wiki"] + " " + topic.get("query", ""),
        "gsrsort": "incoming_links_desc", "gsroffset": offset,
        "prop": "extracts|pageimages|pageprops|categories",
        "exintro": 1, "explaintext": 1, "exchars": 600, "exlimit": 20,
        "piprop": "thumbnail", "pithumbsize": 640, "clshow": "!hidden", "cllimit": 120,
    }
    request = Request(API + "?" + urlencode(params), headers={"User-Agent": USER_AGENT})
    for attempt in range(4):
        try:
            with urlopen(request, timeout=30) as response:
                data = json.load(response)
            error = data.get("error")
            if not error:
                return data
            if error["code"] != "maxlag":
                raise RuntimeError(error)
            delay = 5 * (attempt + 1)
        except (URLError, TimeoutError) as error:
            if isinstance(error, HTTPError) and error.code not in {429, 500, 502, 503, 504}:
                raise
            delay = 5 * (attempt + 1)
        time.sleep(delay)
    raise RuntimeError(f"Wikipedia unavailable for {topic['key']} at offset {offset}")


def build(limit):
    topics = json.loads((ROOT / "topics.json").read_text(encoding="utf-8"))
    catalog = {}
    for topic in topics:
        offset = 0
        count = 0
        while count < limit:
            data = request_pages(topic, offset)
            pages = sorted(data.get("query", {}).get("pages", []), key=lambda page: page["index"])
            for page in pages:
                extract = re.sub(r"\s+", " ", page.get("extract", "")).strip()
                if len(extract) < 70 or "disambiguation" in page.get("pageprops", {}):
                    continue
                page_id = page["pageid"]
                if page_id not in catalog:
                    categories = [entry["title"].split(":", 1)[-1] for entry in page.get("categories", [])]
                    image = page.get("thumbnail", {}).get("source", "")
                    if urlparse(image).hostname not in {"upload.wikimedia.org", "thumb.wikimedia.org"}:
                        image = ""
                    catalog[page_id] = [page["title"], page_id, extract, None, categories[:12], [], [], image]
                catalog[page_id][6].append(topic["key"])
                count += 1
                if count == limit:
                    break
            if len(pages) < 20:
                break
            offset += 20
        print(f"{topic['label']}: {count}", flush=True)
    return list(catalog.values())


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--per-topic", type=int, default=76)
    args = parser.parse_args()
    pages = build(args.per_topic)
    output = ROOT / "catalog.json.gz"
    temporary = output.with_suffix(".tmp")
    serialized = json.dumps({"pages": pages}, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    temporary.write_bytes(gzip.compress(serialized, compresslevel=9, mtime=0))
    temporary.replace(output)
    print(f"{len(pages)} уникальных статей")


if __name__ == "__main__":
    main()
