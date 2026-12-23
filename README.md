# הוצאות הבית

אפליקציה לניהול תקציב הבית לשני משתמשים: הכנסות, הוצאות קבועות והוצאות משתנות, עם תכנון מול ביצוע.
רצה כ-Cloudflare Worker עם מסד נתונים D1.

- `src/worker.js` – ה-API, הכניסה והסשנים
- `public/` – הממשק; החישובים ב-`public/money.js`
- `migrations/` – מבנה מסד הנתונים

## פיתוח

    npm ci
    npm test
    npm run dev

להקמה מקומית צריך קוד הקמה. במסד נשמר רק ה-SHA-256 שלו (באותיות גדולות), בטבלה `settings` תחת המפתח `setup_code_hash`.

## פריסה

`npx wrangler deploy`, או חיבור הריפו ב-Cloudflare (Workers Builds), ואז כל push לענף הראשי נפרס לבד.
