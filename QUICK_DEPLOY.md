# ⚡ Быстрое развертывание на Render

## 🚀 За 5 минут

### 1. Подготовка (2 мин)
1. Получите токен бота от @BotFather в Telegram
2. Загрузите код в GitHub репозиторий

### 2. Render (3 мин)
1. Зайдите на [render.com](https://render.com)
2. "New" → "Web Service" → выберите ваш репозиторий
3. Настройки:
   - **Build Command**: `npm install`
   - **Start Command**: `npm start`
4. Environment Variables:
   - `NODE_ENV` = `production`
   - `BOT_TOKEN` = `ваш_токен_от_BotFather`
5. "Create Web Service"

### 3. Готово! ✅
- Дождитесь сборки (5-10 мин)
- Проверьте: `https://your-app.onrender.com/health`
- Должен показать `"mode": "webhook"`

## 🔧 Что исправлено

✅ **Автоматический webhook** - больше не нужно указывать WEBHOOK_URL  
✅ **Keep-alive** - сервис не засыпает (пинг каждые 14 мин)  
✅ **Правильный режим** - автоматически webhook в продакшене  
✅ **Диагностика** - endpoints для проверки статуса  

## 🚨 Если что-то не работает

1. **Проверьте логи** в Render Dashboard
2. **Убедитесь** что `NODE_ENV=production`
3. **Проверьте** `/webhook-info` endpoint
4. **Перезапустите** сервис в Dashboard

---
**Теперь бот работает 24/7 без засыпания! 🎉**