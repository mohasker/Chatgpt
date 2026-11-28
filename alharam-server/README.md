# نظام فواتير الحرم — نسخة السيرفر (V.1.0.0)

نفس واجهة ووظائف النظام، لكن على سيرفر الشركة بدل claude.ai:
- دخول باسم المستخدم وكلمة المرور فقط (الصلاحيات يطبقها السيرفر).
- قاعدة بيانات SQLite في ملف واحد داخل `/data`، ونسخة احتياطية كاملة كل ليلة (آخر 30 يوماً).
- طباعة مباشرة من المتصفح، وقابل للتثبيت كتطبيق (PWA) على الكمبيوتر والموبايل.
- بدون مكتبات خارجية: Node.js 22 فقط.

## التشغيل محلياً
```bash
cd alharam-invoices && python3 build.py      # يبني public/index.html
cd ../alharam-server && node --no-warnings server.js   # http://localhost:8080
```

## النشر على الـ VPS (Hostinger)
1. سجل DNS: `invoices.alharam.qa` → عنوان الـ VPS (A record).
2. مشروع Docker جديد باسم `alharam` من `docker-compose.yml` (يعمل خلف Traefik الموجود مع n8n ويأخذ شهادة HTTPS تلقائياً).
3. الدخول أول مرة: `admin` بكلمة المرور المؤقتة، ثم تغييرها فوراً.
4. نقل البيانات: من النظام القديم «تنزيل نسخة احتياطية كاملة»، ثم في النظام الجديد: الإعدادات ← استعادة من ملف.

## التحديث
بعد أي تعديل: `python3 alharam-invoices/build.py`، ثم commit و push، ثم «Update project» للمشروع `alharam` من Hostinger.

## الواجهات البرمجية
| المسار | الوصف |
|---|---|
| `POST /api/login` · `POST /api/logout` · `GET /api/me` | الدخول والجلسة (Cookie موقّع، HttpOnly) |
| `GET /api/all` · `GET /api/changes?since=` | تحميل البيانات والتحديثات اللحظية |
| `GET/PUT/DELETE /api/doc/:col/:id` · `POST /api/doc/:col` | المستندات |
| `POST /api/lease/:key` | حجز مؤقت لترقيم المستندات |
| `POST /api/assets` · `GET /_blob/:id` | صور قوالب الشيكات |
| `GET /api/backup` · `GET /api/backups` · `POST /api/backups/now` | النسخ الاحتياطية (للإدارة) |
