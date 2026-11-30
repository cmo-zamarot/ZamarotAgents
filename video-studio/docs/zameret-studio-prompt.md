# פרומפט לסוכן של צמרת: "לסטודיו" מעמוד רעיונות מהשיחות

## המטרה
בעמוד **רעיונות מהשיחות** (`/call-ideas`) אפשר לשלוח רעיון אחד או כמה רעיונות מסומנים ל**סטודיו הווידאו**. זה כלי חיצוני שבו Claude מפיק סרטונים. הסטודיו לא יכול לקרוא לצמרת בעצמו, ולכן הוא מושך את הרעיונות דרך ה־Agent API:
1. אדם בצמרת לוחץ "לסטודיו". הרעיון מסומן `studio_status = requested`.
2. Claude של הסטודיו קורא `studio.requests.list`, פותח בכל רעיון טיוטת בריף, ומחזיר `studio.requests.update` עם `imported` וקישור להפקה.
3. בצמרת רואים ליד הרעיון "בסטודיו ↗" עם קישור.

## מה קיים היום (לא לשבור)
- ישות `CallIdea` (`base44/entities/CallIdea.jsonc`). השדה `status` מקבל את הערכים `new | picked | sent | rejected`. הערך `sent` פירושו שהרעיון נשלח לבנק הרעיונות (`to_bank`, `idea_node_id`). **לא לשנות את המשמעות שלו.** הסטודיו הוא מסלול נפרד עם שדות משלו.
- פונקציה `base44/functions/call-ideas/entry.ts` עם הפעולות `list`, `set_status`, `to_bank`, `clip`, `backfill`. ההרשאות שם: admin או מי שיש לו את העמוד `call_ideas`.
- עמוד `src/pages/CallIdeas.jsx`. בכל שורה יש היום "לבנק", "נבחר" ו"לא רלוונטי".
- Agent API: `base44/functions/agent-api`, התיעוד ב־`base44/shared/agentDocs.ts` (כולל `SCOPES` ו־"What's new"), תבניות תפקידים ב־`base44/shared/agentRoles.ts`.

## 1. ישות: שדות חדשים ב־`CallIdea`
להוסיף, כולם אופציונליים:
| שדה | סוג | משמעות |
|---|---|---|
| `studio_status` | string | ריק, או `requested` / `imported` / `failed` |
| `studio_requested_at` | date-time | מתי נשלח לסטודיו |
| `studio_requested_by` | string | שם או אימייל של מי ששלח |
| `studio_note` | string (עד 500) | הערה למפיק ("לעשות את זה קצר, 20 שניות") |
| `studio_production_id` | string | מזהה ההפקה בסטודיו (הסטודיו מחזיר אותו) |
| `studio_url` | string | קישור להפקה בסטודיו (הסטודיו מחזיר אותו) |
| `studio_error` | string | סיבת כישלון, כשיש |
| `studio_updated_at` | date-time | עדכון אחרון מהסטודיו |

## 2. פונקציה `call-ideas`: שתי פעולות חדשות
אותה בדיקת הרשאות כמו בשאר הפעולות.
- **`to_studio`** עם `{ ids: string[], note?: string }`. מקבלים עד 50 מזהים. דילוג על רעיון שנמחק (`deleted_at`), נדחה (`status = rejected`), או שכבר במצב `requested` או `imported`. לכל השאר:
  `studio_status: "requested"`, `studio_requested_at: now`, `studio_requested_by: by`, `studio_note: note`, `studio_error: ""`.
  אם `status === "new"`, להעביר ל־`picked`. מחזירים `{ ideas: [...updated], skipped: [{ id, reason }] }`.
- **`studio_cancel`** עם `{ id }`. מותר רק כשהמצב `requested` או `failed`. מאפס את `studio_status` ל־`""`.

## 3. ממשק: `src/pages/CallIdeas.jsx`
- **בחירה מרובה:** עמודת תיבת סימון בכל שורה, ותיבה בכותרת לבחירת כל השורות המוצגות לפי הסינון הנוכחי.
- **פס פעולה דביק** שמופיע כשיש בחירה: "נבחרו N", שדה הערה קצר אופציונלי ("הערה לסטודיו"), כפתור ראשי **"לסטודיו"** (אייקון `Clapperboard` מ־lucide) ו"ניקוי בחירה". אחרי שליחה מציגים toast: "נשלח לסטודיו (N). בסטודיו: 'ייבוא מצמרת'". אם היו דילוגים, מוסיפים כמה ולמה.
- **בכל שורה:** כפתור קטן "לסטודיו" ליד "לבנק", שמופיע כש־`studio_status` ריק או `failed`.
- **סטטוס סטודיו בשורה (Pill):**
  - `requested`: "ממתין לסטודיו", עם אפשרות ביטול (`studio_cancel`).
  - `imported`: "בסטודיו ↗", קישור ל־`studio_url` בלשונית חדשה.
  - `failed`: "נכשל בסטודיו", עם `studio_error` ב־title, וכפתור "שוב".
- **סינון:** להוסיף ל־Segmented את "בסטודיו" (`studio_status` לא ריק).
- **קישור ישיר:** `/call-ideas?idea=<id>` גולל לשורה ומדגיש אותה. הסטודיו משתמש בכתובת הזו כקישור חזרה.
- **עיצוב:** הרכיבים הקיימים (`Button`, `IconButton`, `Pill`, `Segmented`), RTL, ובלי ספריות חדשות.

## 4. Agent API: תחום `studio`
- להוסיף ל־`SCOPES` את `studio:read` ו־`studio:write`.
- **`studio.requests.list`** (`studio:read`). פרמטרים: `status` (ברירת מחדל `requested`; גם `imported` / `failed` / `all`), `limit` (ברירת מחדל 50, מקסימום 200). מחזיר `requests`, לפי `studio_requested_at` מהישן לחדש. כל פריט:
  `{ id, title, angle, format, topic, quote, day, note: studio_note, requested_by: studio_requested_by, requested_at: studio_requested_at, studio_status, studio_production_id, studio_url, app_url }`
  כש־`app_url = "https://zameres.base44.app/call-ideas?idea=<id>"` (או הדומיין הציבורי של האפליקציה).
  **לא להחזיר שם לקוח, מספר טלפון, `call_id`, `agent_name` או קישור להקלטה.** הציטוט (`quote`) כבר נשמר בלי שם, וזה מספיק.
- **`studio.requests.update`** (`studio:write`). פרמטרים: `id`, `studio_status` (`imported` / `failed`), `production_id`, `studio_url`, `note`. כותב `studio_production_id`, `studio_url`, `studio_updated_at = now`, ובכישלון גם `studio_error = note`. מחזיר `{ request }` באותה צורה. אסור לשנות אף שדה אחר.
- כל קריאה נכתבת ב־audit log כרגיל.
- **תיעוד:** סעיף "Studio" ב־`agentDocs.ts` עם טבלת שתי הפעולות, ורשומה ב־"What's new" (הסטודיו יקרא אותה דרך `updates`).
- **תפקיד ב־`agentRoles.ts`:** "סטודיו וידאו", עם ה־scope `studio:write` בלבד ותיאור: "מושך רעיונות שנשלחו לסטודיו ומחזיר קישור להפקה".

## 5. סוכן ומפתח
- ב־Admin → Agents ליצור סוכן **"סטודיו וידאו"** מהתפקיד הזה, עם `studio:write` בלבד ובלי שום scope אחר.
- להנפיק מפתח. **המפתח מוצג פעם אחת. לא לשלוח אותו בצ׳אט, במייל או במשימה.** את המפתח מכניסים בטופס המאובטח ש־Claude של הסטודיו פותח (סוד רשת ל־`zameres.base44.app` בכותרת `X-Api-Key`).

## 6. בדיקות קבלה
1. מסמנים שלושה רעיונות ולוחצים "לסטודיו" עם הערה. שלושתם מקבלים "ממתין לסטודיו". רעיון שנדחה בבחירה מדולג ומוסבר ב־toast.
2. קריאת `studio.requests.list` עם מפתח הסטודיו מחזירה בדיוק שלושה פריטים, עם ההערה ו־`app_url`, ובלי שם לקוח, `call_id` או הקלטה.
3. קריאת `studio.requests.update` עם `{id, studio_status:"imported", production_id:"z-<id>", studio_url:"https://claude.ai/artifact/4a9wU3vcK1mjBxWMjnydkW#p-z-<id>"}` הופכת את השורה ל"בסטודיו ↗" עם קישור עובד.
4. `failed` עם הערה מציג "נכשל בסטודיו" ואת הסיבה, ואחרי "שוב" הרעיון חוזר ל־`requested`.
5. מפתח בלי `studio:read` מקבל 403 על `studio.requests.list`.
6. "לבנק" ו־`to_bank` ממשיכים לעבוד כמו קודם, וה־`status` של רעיון לא משתנה ל־`sent` בגלל שליחה לסטודיו.
