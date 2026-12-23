# הוצאות הבית

אפליקציה לניהול תקציב הבית לשני משתמשים: הכנסות, הוצאות קבועות והוצאות משתנות, עם תכנון מול ביצוע.
רצה כ-Cloudflare Worker עם מסד נתונים D1.

- `src/worker.js` – ה-API, הכניסה והסשנים
- `public/` – הממשק; החישובים ב-`public/money.js`
- `public/statement.js` – קריאת קובצי פירוט אשראי, בדפדפן בלבד
- `migrations/` – מבנה מסד הנתונים

## פיתוח

    npm ci
    npm test
    npm run dev

להקמה מקומית צריך קוד הקמה. במסד נשמר רק ה-SHA-256 שלו (באותיות גדולות), בטבלה `settings` תחת המפתח `setup_code_hash`.

## פריסה

כל push לענף `claude/brave-hopper-xjvfwi` נפרס לכתובת `budget.tkb-pro.com` דרך Cloudflare Workers Builds.
אפשר לפרוס גם מ-GitHub: **Actions**, ואז **Deploy to Cloudflare**. זה דורש את ה-secrets `CLOUDFLARE_API_TOKEN` ו-`CLOUDFLARE_ACCOUNT_ID`.

הפריסה לא מריצה migrations. קובץ חדש ב-`migrations/` צריך להחיל על מסד הנתונים `limitme` לפני ה-push.
