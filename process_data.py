import json, xmltodict
import mwparserfromhell
import gzip
import bz2
import re

# Настройки файлов
DUMP_ARTICLES = "ruwiki-latest-pages-articles.xml.bz2"
DUMP_PAGELINKS = "ruwiki-latest-pagelinks.sql.gz"
OUT_JSON = "smoldata.json"

# Лимиты и фильтры
MAX_ARTICLES = 80000
TARGET_CATEGORIES = ["философия", "психология", "экономика", "литература", "социология", "история", "искусство"]
PRIORITY_CATEGORIES = ["философия", "экономика"]

all_categories = {}
all_pages = {}

def clean_wiki_text(text):
    # Предочистка: удаляем <ref> теги целиком, так как mwparserfromhell оставляет их содержимое
    text = re.sub(r'<ref[^>]*>.*?</ref>', '', text, flags=re.DOTALL|re.IGNORECASE)
    text = re.sub(r'<ref[^>]*/>', '', text, flags=re.IGNORECASE)
    # Удаляем запросы источников
    text = re.sub(r'\[источник[^\]]*\]', '', text, flags=re.IGNORECASE)

    # Убираем все {{sfn...}} и подобные ссылки на источники, чтобы они не превращались в текст
    text = re.sub(r'\{\{(?:sfn|книга|статья|cite|ref)[^}]*\}\}', '', text, flags=re.IGNORECASE)

    # Превращаем шаблоны профессий/ролей вида {{филолог|...}} в слово 'филолог'
    def template_replacer(match):
        content = match.group(1)
        parts = content.split('|')
        first_part = parts[0].strip()
        
        # Игнорировать служебные шаблоны
        if re.match(r'^(?:lang|lang-[a-z]+|нп|iw|не переведено|к|статья|cite|ref)$', first_part, re.IGNORECASE):
            return ''
            
        # Разрешаем буквы русского и английского алфавита, пробелы, дефисы. Слэши убираем (типа философ/кат -> философ)
        if re.match(r'^[а-яА-ЯёЁa-zA-Z\s/-]+$', first_part):
            return first_part.split('/')[0].strip()
        return ''

    text = re.sub(r'\{\{([^}]+)\}\}', template_replacer, text)

    # Очистка вики-кода через mwparserfromhell
    text = mwparserfromhell.parse(text).strip_code().strip()
    
    # Регулярки для очистки мусора от удалённых шаблонов (пустые скобки, запятые)
    dirty_words = r'(?:(?:также|от|или)\b|\bи\b|;|,|\s|-)+'
    text = re.sub(r'\(\s*' + dirty_words + r'\)', '', text, flags=re.IGNORECASE)
    text = re.sub(r'\(\s*' + dirty_words, '(', text, flags=re.IGNORECASE)
    text = re.sub(dirty_words + r'\s*\)', ')', text, flags=re.IGNORECASE)
    
    # Убираем повисшую внутри скобок пунктуацию (напр. "— ,")
    text = re.sub(r'([—\-])\s*[,;:]+', r'\1 ', text)
    text = re.sub(r'[,;:]+\s*([—\-])', r' \1', text)
    text = re.sub(r'[,;:]\s*[,;:]+', ',', text)
    
    # Если застряла скобка которая после всех удалений стала начинаться на тире, запятую или пробел
    text = re.sub(r'\([\s.,;:—–\-−][^)]*\)', '', text)
    
    text = text.replace('()', '')
    text = re.sub(r'\s+([.,;)])', r'\1', text)
    
    # Удаляем застрявшие имена файлов (напр. Image.jpg) и размеры (22px)
    text = re.sub(r'(?i)\b[a-zA-Z0-9_\- ]+\.(?:jpg|png|svg|jpeg|gif)\b', '', text)
    text = re.sub(r'(?i)\b\d+px\b', '', text)
    
    text = text.replace('  ', ' ').strip()
    return text

def process_page(xml):
    try:
        page = xmltodict.parse(xml)["page"]
        title = page["title"]
        text = page["revision"]["text"]["#text"]
        if text is None: return False
    except (KeyError, TypeError):
        return False
        
    # Проверка на перенаправления (нам нужны только полные статьи)
    if text.upper().startswith(("#REDIRECT", "#ПЕРЕНАПРАВЛЕНИЕ")):
        return False
        
    # Извлечение категорий (учитываем регистр и пробелы)
    categories = [cat.split("|")[0].split("]")[0].strip().replace("_", " ") 
                  for cat in re.split(r'\[\[(?:Категория|Category):', text, flags=re.IGNORECASE)[1:]]
    
    # Проверка: входит ли статья в наши целевые темы
    is_target = any(any(target in cat.lower() for target in TARGET_CATEGORIES) for cat in categories)
    
    if not is_target:
        return False

    # Очистка текста: убираем инфобоксы, файлы и лишнюю разметку
    text_toparse = "\n".join(x for x in text.split("\n") 
                             if not x.lower().startswith(("thumb|", "мини|", "файл:", "file:")) 
                             and not x.upper().startswith("__NOTOC__") 
                             and (len(x) == 0 or not x[0] in "{}[]|&<>-*= ")).strip("\n")
    
    # Удаляем осиротевшие фрагменты ref-тегов (когда открывающий тег был на отфильтрованной строке)
    text_toparse = re.sub(r'^[^<\n]*</ref>.*$', '', text_toparse, flags=re.MULTILINE|re.IGNORECASE)
    
    # Берем первые несколько абзацев
    text_toparse = "\n".join(text_toparse.split("\n\n")[0].split("\n")[:8])
    
    parsed_text = clean_wiki_text(text_toparse)
    
    # Ограничение длины текста для "карточки" в ленте
    if len(parsed_text) > 400:
        parsed_text = parsed_text[:397] + "..."

    # Поиск изображения (логотип, фото или первая картинка)
    thumb = None
    img_match = re.search(r'\| *(?:изображение|фото|логотип|image|photo|logo) *= *([^|\n}]+)', text, re.IGNORECASE)
    if img_match:
        thumb = img_match.group(1).strip()
    elif "[[Файл:" in text or "[[File:" in text:
        try:
            thumb = re.split(r'\[\[(?:File|Файл):', text, flags=re.IGNORECASE)[1].split("|")[0].split("]")[0].strip()
        except IndexError: pass

    all_pages[title] = {
        "id": int(page["id"]),
        "title": title,
        "text": parsed_text,
        "categories": categories,
        "thumb": thumb,
        "disambiguation": any(x in text.lower() for x in ["{{неоднозначность}}", "{{disambig}}", "{{numberdis}}"]),
    }

    for category in categories:
        if category not in all_categories:
            all_categories[category] = []
        all_categories[category].append(title)
        
    return True

print(f"Начинаю обработку. Цель: {MAX_ARTICLES} статей...")

current_entry = None
count = 0
priority_count = 0
MAX_NON_PRIORITY = int(MAX_ARTICLES * 0.4)

with bz2.open(DUMP_ARTICLES, "rt", encoding="utf-8") as f:
    for i, l in enumerate(f):
        if l == "  <page>\n":
            current_entry = ""
        if l == "  </page>\n":
            current_entry += "  </page>"
            if process_page(current_entry):
                try:
                    page = xmltodict.parse(current_entry)["page"]
                    text = page["revision"]["text"]["#text"]
                    categories = [cat.split("|")[0].split("]")[0].strip().replace("_", " ") 
                                  for cat in re.split(r'\[\[(?:Категория|Category):', text, flags=re.IGNORECASE)[1:]]
                    is_priority = any(any(target in cat.lower() for target in PRIORITY_CATEGORIES) for cat in categories)
                except (KeyError, TypeError):
                    is_priority = False
                    
                if not is_priority and (count - priority_count) >= MAX_NON_PRIORITY:
                    # Убираем статью из all_pages и категорий, если квота на "остальные" уже заполнена
                    # title нужно взять из xml, проще просто удалить последний добавленный
                    try:
                        title = xmltodict.parse(current_entry)["page"]["title"]
                        if title in all_pages:
                            categories_to_remove = all_pages[title]["categories"]
                            del all_pages[title]
                            for cat in categories_to_remove:
                                if title in all_categories[cat]:
                                    all_categories[cat].remove(title)
                    except:
                        pass
                else:
                    count += 1
                    if is_priority:
                        priority_count += 1
                
                if count % 500 == 0:
                    print(f"Собрано статей: {count} (приоритетных: {priority_count})...")
                
                if count >= MAX_ARTICLES:
                    print("Лимит по статьям достигнут с учетом приоритетной квоты. Останавливаю сбор.")
                    break
            current_entry = None
        if current_entry is not None:
            current_entry += l

print("Обработка связей (pagelinks)... Это может занять 5-10 минут.")
links = {}

# Создаем SET для мгновенного поиска (O(1) вместо O(N))
target_ids = {p["id"] for p in all_pages.values()}

INSERT_SYNTAX = "INSERT INTO `pagelinks` VALUES "

with gzip.open(DUMP_PAGELINKS, "rt", encoding="utf-8", errors='ignore') as f:
    for line_num, l in enumerate(f):
        if not l.startswith(INSERT_SYNTAX):
            continue
            
        # Убираем синтаксис SQL и разбиваем на кортежи
        # Формат обычно: (from_id, namespace, title, from_namespace)
        content = l[len(INSERT_SYNTAX):-3] # Убираем заголовок и ");\n"
        
        # Используем регулярку, чтобы надежно вытащить (from, to)
        # Это быстрее и надежнее, чем сложный split
        entries = re.findall(r'\((\d+),(\d+),\'(.*?)\',(\d+)\)', content)
        
        for from_id_str, namespace, to_title, from_ns in entries:
            from_id = int(from_id_str)
            
            # Проверяем, есть ли эта страница в нашем наборе 80к
            if from_id in target_ids:
                if from_id not in links:
                    links[from_id] = []
                
                # Сохраняем только ссылки на другие статьи (namespace 0)
                # В Xikipedia ссылки хранятся как ID или заголовки
                links[from_id].append(to_title.replace('_', ' '))

        if line_num % 500 == 0:
            print(f"Обработано строк дампа: {line_num}...", end='\r')

print("\nСвязи обработаны.")

print("Формирование финального JSON...")
pages_final = []
noPageMaps = {}
for page in all_pages.values():
    # Проверка на пустые статьи и служебные страницы
    if page["disambiguation"] or len(page["text"]) < 20 or ":" in page["title"]:
        noPageMaps[page["id"]] = page["title"]
        continue
    
    pages_final.append([
        page["title"],
        page["id"],
        page["text"],
        page["thumb"],
        page["categories"],
        links.get(page["id"], [])
    ])

# Сохранение
with open(OUT_JSON, "w", encoding="utf-8") as f:
    json.dump({"pages": pages_final, "noPageMaps": noPageMaps, "subCategories": {}}, f, separators=(',', ':'), ensure_ascii=False)

print(f"Готово! Файл {OUT_JSON} создан. Итого статей: {len(pages_final)}")