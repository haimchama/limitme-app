# הוצאות הבית

אפליקציה לניהול תקציב הבית לשני משתמשים: הכנסות, הוצאות קבועות והוצאות משתנות, עם תכנון מול ביצוע.
רצה כ-Cloudflare Worker עם מסד נתונים D1.

- `src/worker.js` – ה-API, הכניסה והסשנים
- `src/chat.js` – העוזר. קורא נתונים ומציע שינויים; הביצוע רק אחרי אישור בממשק
- `src/providers.js` – ספקי ה-AI: Workers AI (בלי מפתח), Gemini (Secret בשם `GEMINI_API_KEY`), Claude (Secret בשם `ANTHROPIC_API_KEY`)
- `public/` – הממשק; החישובים ב-`public/money.js`
- `public/statement.js`, `public/pdf.js` – קריאת קובצי פירוט אשראי, בדפדפן בלבד. `public/vendor/pdfjs` הוא העתק של pdfjs-dist
- `migrations/` – מבנה מסד הנתונים

## פיתוח

    npm ci
    npm test
    npm run dev

להקמה מקומית צריך קוד הקמה. במסד נשמר רק ה-SHA-256 שלו (באותיות גדולות), בטבלה `settings` תחת המפתח `setup_code_hash`.

## פריסה

כל push לענף `claude/brave-hopper-xjvfwi` נפרס לכתובת `budget.tkb-pro.com` דרך Cloudflare Workers Builds.

הפריסה לא מריצה migrations. קובץ חדש ב-`migrations/` צריך להחיל על מסד הנתונים `limitme` לפני ה-push.
