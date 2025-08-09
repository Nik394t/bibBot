const TelegramBot = require('node-telegram-bot-api');
const cron = require('node-cron');
const sqlite3 = require('sqlite3').verbose();
const moment = require('moment-timezone');
const fs = require('fs');
const path = require('path');
const express = require('express');
require('dotenv').config();

// Конфигурация
let BOT_TOKEN, GROUP_CHAT_ID;

// Пробуем загрузить из .env, если не получается - из config.js
if (process.env.BOT_TOKEN) {
    BOT_TOKEN = process.env.BOT_TOKEN;
    GROUP_CHAT_ID = process.env.GROUP_CHAT_ID;
} else {
    const config = require('./config.js');
    BOT_TOKEN = config.BOT_TOKEN;
    GROUP_CHAT_ID = config.GROUP_CHAT_ID;
}

const PORT = process.env.PORT || 3000;
const NODE_ENV = process.env.NODE_ENV || 'development';

// Автоматически определяем WEBHOOK_URL для Render
let WEBHOOK_URL = process.env.WEBHOOK_URL;
if (NODE_ENV === 'production' && !WEBHOOK_URL && process.env.RENDER_SERVICE_NAME) {
    WEBHOOK_URL = `https://${process.env.RENDER_SERVICE_NAME}.onrender.com`;
}

// Создаем Express приложение
const app = express();
app.use(express.json());

// Создаем бота
let bot;
const useWebhook = NODE_ENV === 'production' || process.env.USE_WEBHOOK === 'true';

if (useWebhook) {
    // Используем вебхуки в продакшене
    bot = new TelegramBot(BOT_TOKEN);
    console.log('🌐 Webhook mode enabled');
    console.log(`📡 Webhook URL: ${WEBHOOK_URL || 'будет установлен автоматически'}`);
} else {
    // Используем поллинг в разработке
    bot = new TelegramBot(BOT_TOKEN, { polling: true });
    console.log('🔄 Polling mode enabled');
}

// Инициализация базы данных
const dbPath = process.env.NODE_ENV === 'production' 
    ? path.join(__dirname, 'data', 'bible_bot.db')
    : path.join(__dirname, 'bible_bot.db');
const db = new sqlite3.Database(dbPath);

// План чтения на 365 дней
const readingPlan = require('./reading_plan.json');

// Создание таблиц
db.serialize(() => {
    // Таблица пользователей
    db.run(`CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY,
        telegram_id INTEGER UNIQUE,
        username TEXT,
        first_name TEXT,
        start_date TEXT,
        current_day INTEGER DEFAULT 1,
        is_active INTEGER DEFAULT 1,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`);

    // Таблица прогресса чтения
    db.run(`CREATE TABLE IF NOT EXISTS reading_progress (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER,
        day INTEGER,
        date TEXT,
        completed INTEGER DEFAULT 0,
        completed_at DATETIME,
        FOREIGN KEY (user_id) REFERENCES users (telegram_id)
    )`);

    // Таблица настроек уведомлений
    db.run(`CREATE TABLE IF NOT EXISTS notification_settings (
        user_id INTEGER PRIMARY KEY,
        morning_time TEXT DEFAULT '06:00',
        timezone TEXT DEFAULT 'Europe/Moscow',
        enabled INTEGER DEFAULT 1,
        FOREIGN KEY (user_id) REFERENCES users (telegram_id)
    )`);
});

// Функция для создания динамической клавиатуры
async function getMainKeyboard(telegramId) {
    try {
        const user = await getUser(telegramId);
        if (!user) {
            return {
                reply_markup: {
                    keyboard: [
                        ['📖 Сегодняшнее чтение', '✅ Отметить прочитанным'],
                        ['📊 Мой прогресс', '⚙️ Настройки'],
                        ['👥 Прогресс группы', '❓ Помощь']
                    ],
                    resize_keyboard: true,
                    one_time_keyboard: false
                }
            };
        }

        // Вычисляем актуальный день
        const actualCurrentDay = getActualCurrentDay(user);
        let currentDay = user.current_day;
        
        // Обновляем день если нужно
        if (actualCurrentDay > currentDay && actualCurrentDay <= 365) {
            currentDay = actualCurrentDay;
            await updateUserCurrentDay(user.telegram_id, currentDay);
        }

        // Проверяем, отмечен ли текущий день
        const isCompleted = await isDayCompleted(telegramId, currentDay);
        const markButtonText = isCompleted ? '❌ Снять отметку' : '✅ Отметить прочитанным';

        return {
            reply_markup: {
                keyboard: [
                    ['📖 Сегодняшнее чтение', markButtonText],
                    ['📊 Мой прогресс', '⚙️ Настройки'],
                    ['👥 Прогресс группы', '❓ Помощь']
                ],
                resize_keyboard: true,
                one_time_keyboard: false
            }
        };
    } catch (error) {
        console.error('Ошибка при создании клавиатуры:', error);
        return {
            reply_markup: {
                keyboard: [
                    ['📖 Сегодняшнее чтение', '✅ Отметить прочитанным'],
                    ['📊 Мой прогресс', '⚙️ Настройки'],
                    ['👥 Прогресс группы', '❓ Помощь']
                ],
                resize_keyboard: true,
                one_time_keyboard: false
            }
        };
    }
}

// Статическая клавиатура для случаев, когда нет пользователя
const mainKeyboard = {
    reply_markup: {
        keyboard: [
            ['📖 Сегодняшнее чтение', '✅ Отметить прочитанным'],
            ['📊 Мой прогресс', '⚙️ Настройки'],
            ['👥 Прогресс группы', '❓ Помощь']
        ],
        resize_keyboard: true,
        one_time_keyboard: false
    }
};

const settingsKeyboard = {
    reply_markup: {
        keyboard: [
            ['🔔 Время уведомлений', '🌍 Часовой пояс'],
            ['🔄 Сбросить прогресс', '🔙 Назад']
        ],
        resize_keyboard: true,
        one_time_keyboard: false
    }
};

// Функции для работы с базой данных
function getUser(telegramId) {
    return new Promise((resolve, reject) => {
        db.get('SELECT * FROM users WHERE telegram_id = ?', [telegramId], (err, row) => {
            if (err) reject(err);
            else resolve(row);
        });
    });
}

function createUser(telegramId, username, firstName, startDay = 1) {
    return new Promise((resolve, reject) => {
        // Вычисляем правильную дату начала
        // Если startDay = 1, то начинаем сегодня
        // Если startDay = 13, то начали 12 дней назад
        const startDate = moment().subtract(startDay - 1, 'days').format('YYYY-MM-DD');
        
        db.run(
            'INSERT OR REPLACE INTO users (telegram_id, username, first_name, start_date, current_day, is_active) VALUES (?, ?, ?, ?, ?, 1)',
            [telegramId, username, firstName, startDate, startDay],
            function(err) {
                if (err) reject(err);
                else {
                    // Создаем настройки уведомлений
                    db.run('INSERT OR REPLACE INTO notification_settings (user_id) VALUES (?)', [telegramId]);
                    
                    // Если пользователь начинает не с первого дня, создаем записи прогресса для предыдущих дней
                    if (startDay > 1) {
                        const completedDays = startDay - 1;
                        for (let day = 1; day <= completedDays; day++) {
                            // Каждый день идет по порядку от даты начала
                            const dayDate = moment(startDate).add(day - 1, 'days').format('YYYY-MM-DD');
                            const completedAt = moment(startDate).add(day - 1, 'days').format('YYYY-MM-DD HH:mm:ss');
                            
                            db.run(
                                'INSERT OR REPLACE INTO reading_progress (user_id, day, date, completed, completed_at) VALUES (?, ?, ?, 1, ?)',
                                [telegramId, day, dayDate, completedAt]
                            );
                        }
                    }
                    
                    resolve(this.lastID);
                }
            }
        );
    });
}

function updateUserProgress(telegramId, day) {
    return new Promise((resolve, reject) => {
        const today = moment().format('YYYY-MM-DD');
        db.run(
            'INSERT OR REPLACE INTO reading_progress (user_id, day, date, completed, completed_at) VALUES (?, ?, ?, 1, CURRENT_TIMESTAMP)',
            [telegramId, day, today],
            function(err) {
                if (err) reject(err);
                else {
                    // НЕ обновляем current_day - день переключается только по реальной дате
                    resolve(this.changes);
                }
            }
        );
    });
}

function getUserProgress(telegramId) {
    return new Promise((resolve, reject) => {
        db.all(
            'SELECT * FROM reading_progress WHERE user_id = ? ORDER BY day',
            [telegramId],
            (err, rows) => {
                if (err) reject(err);
                else resolve(rows);
            }
        );
    });
}

function getAllUsersProgress() {
    return new Promise((resolve, reject) => {
        db.all(`
            SELECT u.first_name, u.username, u.current_day, u.start_date,
                   COUNT(rp.completed) as completed_days
            FROM users u
            LEFT JOIN reading_progress rp ON u.telegram_id = rp.user_id AND rp.completed = 1
            WHERE u.is_active = 1
            GROUP BY u.telegram_id
            ORDER BY completed_days DESC, u.current_day DESC
        `, (err, rows) => {
            if (err) reject(err);
            else resolve(rows);
        });
    });
}

function isDayCompleted(telegramId, day) {
    return new Promise((resolve, reject) => {
        db.get(
            'SELECT completed FROM reading_progress WHERE user_id = ? AND day = ?',
            [telegramId, day],
            (err, row) => {
                if (err) reject(err);
                else resolve(row && row.completed === 1);
            }
        );
    });
}

function removeReadingProgress(telegramId, day) {
    return new Promise((resolve, reject) => {
        db.run(
            'DELETE FROM reading_progress WHERE user_id = ? AND day = ?',
            [telegramId, day],
            function(err) {
                if (err) reject(err);
                else {
                    // НЕ меняем current_day при снятии отметки - день переключается только по реальной дате
                    resolve(this.changes);
                }
            }
        );
    });
}

function getActualCurrentDay(user) {
    // Вычисляем, какой день должен быть сегодня на основе даты начала
    const startDate = moment(user.start_date);
    const today = moment();
    const daysSinceStart = today.diff(startDate, 'days') + 1;
    
    // Возвращаем актуальный день (не больше 365)
    return Math.min(daysSinceStart, 365);
}

function updateUserCurrentDay(telegramId, newCurrentDay) {
    return new Promise((resolve, reject) => {
        db.run(
            'UPDATE users SET current_day = ? WHERE telegram_id = ?',
            [newCurrentDay, telegramId],
            function(err) {
                if (err) reject(err);
                else resolve(this.changes);
            }
        );
    });
}

// Функции для настроек уведомлений
function getUserNotificationSettings(telegramId) {
    return new Promise((resolve, reject) => {
        db.get(
            'SELECT * FROM notification_settings WHERE user_id = ?',
            [telegramId],
            (err, row) => {
                if (err) reject(err);
                else resolve(row);
            }
        );
    });
}

function updateUserNotificationTime(telegramId, time) {
    return new Promise((resolve, reject) => {
        // Сначала пытаемся обновить
        db.run(
            'UPDATE notification_settings SET time = ? WHERE user_id = ?',
            [time, telegramId],
            function(err) {
                if (err) {
                    reject(err);
                } else if (this.changes === 0) {
                    // Если записи не было, создаем новую
                    db.run(
                        'INSERT INTO notification_settings (user_id, time, timezone, enabled) VALUES (?, ?, ?, ?)',
                        [telegramId, time, 'Europe/Moscow', 1],
                        function(err) {
                            if (err) reject(err);
                            else resolve(this.changes);
                        }
                    );
                } else {
                    resolve(this.changes);
                }
            }
        );
    });
}

function updateUserTimezone(telegramId, timezone) {
    return new Promise((resolve, reject) => {
        // Сначала пытаемся обновить
        db.run(
            'UPDATE notification_settings SET timezone = ? WHERE user_id = ?',
            [timezone, telegramId],
            function(err) {
                if (err) {
                    reject(err);
                } else if (this.changes === 0) {
                    // Если записи не было, создаем новую
                    db.run(
                        'INSERT INTO notification_settings (user_id, time, timezone, enabled) VALUES (?, ?, ?, ?)',
                        [telegramId, '06:00', timezone, 1],
                        function(err) {
                            if (err) reject(err);
                            else resolve(this.changes);
                        }
                    );
                } else {
                    resolve(this.changes);
                }
            }
        );
    });
}

function resetUserProgress(telegramId, username, firstName) {
    return new Promise((resolve, reject) => {
        // Сначала удаляем прогресс
        db.run('DELETE FROM reading_progress WHERE user_id = ?', [telegramId], (err) => {
            if (err) {
                reject(err);
                return;
            }
            
            // Затем удаляем пользователя
            db.run('DELETE FROM users WHERE telegram_id = ?', [telegramId], (err) => {
                if (err) {
                    reject(err);
                } else {
                    resolve();
                }
            });
        });
    });
}

// Функции для настроек уведомлений
function getUserNotificationSettings(telegramId) {
    return new Promise((resolve, reject) => {
        db.get(
            'SELECT * FROM notification_settings WHERE user_id = ?',
            [telegramId],
            (err, row) => {
                if (err) reject(err);
                else resolve(row);
            }
        );
    });
}

function updateUserNotificationTime(telegramId, time) {
    return new Promise((resolve, reject) => {
        // Сначала пытаемся обновить
        db.run(
            'UPDATE notification_settings SET time = ? WHERE user_id = ?',
            [time, telegramId],
            function(err) {
                if (err) {
                    reject(err);
                } else if (this.changes === 0) {
                    // Если записи не было, создаем новую
                    db.run(
                        'INSERT INTO notification_settings (user_id, time, timezone, enabled) VALUES (?, ?, ?, ?)',
                        [telegramId, time, 'Europe/Moscow', 1],
                        function(err) {
                            if (err) reject(err);
                            else resolve(this.changes);
                        }
                    );
                } else {
                    resolve(this.changes);
                }
            }
        );
    });
}

function updateUserTimezone(telegramId, timezone) {
    return new Promise((resolve, reject) => {
        // Сначала пытаемся обновить
        db.run(
            'UPDATE notification_settings SET timezone = ? WHERE user_id = ?',
            [timezone, telegramId],
            function(err) {
                if (err) {
                    reject(err);
                } else if (this.changes === 0) {
                    // Если записи не было, создаем новую
                    db.run(
                        'INSERT INTO notification_settings (user_id, time, timezone, enabled) VALUES (?, ?, ?, ?)',
                        [telegramId, '06:00', timezone, 1],
                        function(err) {
                            if (err) reject(err);
                            else resolve(this.changes);
                        }
                    );
                } else {
                    resolve(this.changes);
                }
            }
        );
    });
}

function resetUserProgress(telegramId, username, firstName) {
    return new Promise((resolve, reject) => {
        // Сначала удаляем прогресс
        db.run('DELETE FROM reading_progress WHERE user_id = ?', [telegramId], (err) => {
            if (err) {
                reject(err);
                return;
            }
            
            // Затем удаляем пользователя
            db.run('DELETE FROM users WHERE telegram_id = ?', [telegramId], (err) => {
                if (err) {
                    reject(err);
                } else {
                    resolve();
                }
            });
        });
    });
}

// Обработчики команд
bot.onText(/\/start/, async (msg) => {
    const chatId = msg.chat.id;
    const telegramId = msg.from.id;
    const username = msg.from.username || '';
    const firstName = msg.from.first_name || 'Пользователь';

    try {
        const existingUser = await getUser(telegramId);
        
        if (existingUser) {
            const userKeyboard = await getMainKeyboard(telegramId);
            bot.sendMessage(chatId, 
                `Добро пожаловать обратно, ${firstName}! 🙏\n\n` +
                `Вы находитесь на ${existingUser.current_day} дне плана чтения.\n` +
                `Продолжайте свое духовное путешествие! 📖`,
                userKeyboard
            );
        } else {
            // Новый пользователь
            bot.sendMessage(chatId,
                `Добро пожаловать в бот для чтения Библии! 📖🙏\n\n` +
                `Этот бот поможет вам читать Священное Писание каждый день по специальному плану.\n\n` +
                `Вы новичок в чтении Библии или уже начали изучение?`,
                {
                    reply_markup: {
                        inline_keyboard: [
                            [{ text: '🆕 Я новичок, начну с первого дня', callback_data: 'start_new' }],
                            [{ text: '📚 Уже читаю, укажу свой прогресс', callback_data: 'start_existing' }]
                        ]
                    }
                }
            );
        }
    } catch (error) {
        console.error('Ошибка при обработке /start:', error);
        bot.sendMessage(chatId, 'Произошла ошибка. Попробуйте позже.');
    }
});

// Обработка callback кнопок
bot.on('callback_query', async (callbackQuery) => {
    const message = callbackQuery.message;
    const chatId = message.chat.id;
    const telegramId = callbackQuery.from.id;
    const data = callbackQuery.data;
    const firstName = callbackQuery.from.first_name || 'Пользователь';
    const username = callbackQuery.from.username || '';

    try {
        if (data === 'start_new') {
            await createUser(telegramId, username, firstName, 1);
            bot.editMessageText(
                `Отлично! Вы начинаете свое путешествие с первого дня! 🌟\n\n` +
                `Каждый день в 6:00 утра я буду напоминать вам о чтении.\n` +
                `Вы можете изменить время в настройках.\n\n` +
                `Давайте начнем! 📖`,
                {
                    chat_id: chatId,
                    message_id: message.message_id,
                    reply_markup: { inline_keyboard: [] }
                }
            );
            
            // Показываем главное меню
            setTimeout(async () => {
                const newUserKeyboard = await getMainKeyboard(telegramId);
                bot.sendMessage(chatId, 'Выберите действие:', newUserKeyboard);
            }, 1000);
            
        } else if (data === 'start_existing') {
            bot.editMessageText(
                `Укажите, сколько дней плана вы уже прочитали (от 1 до 365):\n\n` +
                `Например, если вы прочитали 30 дней, напишите: 30`,
                {
                    chat_id: chatId,
                    message_id: message.message_id,
                    reply_markup: { inline_keyboard: [] }
                }
            );
            
            // Устанавливаем состояние ожидания числа
            bot.once('message', async (msg) => {
                if (msg.from.id === telegramId && msg.chat.id === chatId) {
                    const dayNumber = parseInt(msg.text);
                    if (dayNumber >= 1 && dayNumber <= 365) {
                        await createUser(telegramId, username, firstName, dayNumber + 1);
                        // Вычисляем правильную дату начала
                        const actualStartDate = moment().subtract(dayNumber, 'days').format('DD.MM.YYYY');
                        const existingUserKeyboard = await getMainKeyboard(telegramId);
                        bot.sendMessage(chatId,
                            `✅ Отлично! Вы продолжите с ${dayNumber + 1} дня плана. 📖\n\n` +
                            `📊 Прочитано дней: ${dayNumber}\n` +
                            `📅 Дата начала: ${actualStartDate}\n\n` +
                            `🔔 Каждый день в 6:00 утра я буду напоминать вам о чтению.\n` +
                            `⚙️ Время можно изменить в настройках.`,
                            existingUserKeyboard
                        );
                    } else {
                        bot.sendMessage(chatId, 
                            'Пожалуйста, укажите число от 1 до 365.',
                            mainKeyboard
                        );
                    }
                }
            });
            
        } else if (data === 'confirm_reset') {
            try {
                await resetUserProgress(telegramId, username, firstName);
                
                bot.editMessageText(
                    `✅ Прогресс успешно сброшен!\n\n` +
                    `🆕 Теперь выберите, как начать заново:`,
                    {
                        chat_id: chatId,
                        message_id: message.message_id,
                        reply_markup: {
                            inline_keyboard: [
                                [{ text: '🌟 Начать с первого дня', callback_data: 'reset_start_new' }],
                                [{ text: '📚 У меня есть прогресс', callback_data: 'reset_start_existing' }]
                            ]
                        }
                    }
                );
                
            } catch (error) {
                console.error('Ошибка при сбросе прогресса:', error);
                bot.editMessageText(
                    '❌ Произошла ошибка при сбросе прогресса. Попробуйте позже.',
                    {
                        chat_id: chatId,
                        message_id: message.message_id,
                        reply_markup: { inline_keyboard: [] }
                    }
                );
            }
            
        } else if (data === 'cancel_reset') {
            bot.editMessageText(
                '❌ Сброс прогресса отменен.\n\nВаши данные сохранены.',
                {
                    chat_id: chatId,
                    message_id: message.message_id,
                    reply_markup: { inline_keyboard: [] }
                }
            );
            
            // Показываем настройки
            setTimeout(() => {
                bot.sendMessage(chatId, 'Настройки:', settingsKeyboard);
            }, 1000);
            

            
        } else if (data === 'today_reading') {
            const user = await getUser(telegramId);
            if (user) {
                await handleTodayReading(chatId, user);
            } else {
                bot.sendMessage(chatId, 'Пользователь не найден. Начните с команды /start');
            }
            
        // Обработка настройки времени уведомлений
        } else if (data.startsWith('set_time_')) {
            const time = data.replace('set_time_', '');
            try {
                await updateUserNotificationTime(telegramId, time);
                bot.editMessageText(
                    `✅ Время уведомлений изменено на ${time}\n\n` +
                    `Теперь я буду присылать напоминания в ${time} каждый день.`,
                    {
                        chat_id: chatId,
                        message_id: message.message_id,
                        reply_markup: {
                            inline_keyboard: [
                                [{ text: '🔙 Назад к настройкам', callback_data: 'back_to_settings' }]
                            ]
                        }
                    }
                );
            } catch (error) {
                console.error('Ошибка при обновлении времени:', error);
                bot.sendMessage(chatId, 'Ошибка при сохранении настроек. Попробуйте позже.');
            }
        }
        
        // Обработка настройки часового пояса
        else if (data.startsWith('set_timezone_')) {
            const timezone = data.replace('set_timezone_', '');
            try {
                await updateUserTimezone(telegramId, timezone);
                bot.editMessageText(
                    `✅ Часовой пояс изменен на ${timezone}\n\n` +
                    `Уведомления будут приходить по времени вашего часового пояса.`,
                    {
                        chat_id: chatId,
                        message_id: message.message_id,
                        reply_markup: {
                            inline_keyboard: [
                                [{ text: '🔙 Назад к настройкам', callback_data: 'back_to_settings' }]
                            ]
                        }
                    }
                );
            } catch (error) {
                console.error('Ошибка при обновлении часового пояса:', error);
                bot.sendMessage(chatId, 'Ошибка при сохранении настроек. Попробуйте позже.');
            }
        }
        
        // Обработка кнопки "Назад к настройкам"
        else if (data === 'back_to_settings') {
            bot.editMessageText(
                'Настройки:',
                {
                    chat_id: chatId,
                    message_id: message.message_id,
                    reply_markup: settingsKeyboard.reply_markup
                }
            );
        
        // Обработка сброса с начала заново
        } else if (data === 'reset_start_new') {
            await createUser(telegramId, username, firstName, 1);
            bot.editMessageText(
                `🌟 Отлично! Вы начинаете свое новое путешествие с первого дня!\n\n` +
                `📅 Дата начала: ${moment().format('DD.MM.YYYY')}\n` +
                `🔔 Каждый день в 6:00 утра я буду напоминать вам о чтении.\n` +
                `⚙️ Время можно изменить в настройках.\n\n` +
                `📖 Давайте начнем изучение Священного Писания!`,
                {
                    chat_id: chatId,
                    message_id: message.message_id,
                    reply_markup: { inline_keyboard: [] }
                }
            );
            
            // Показываем главное меню
            setTimeout(async () => {
                const newKeyboard = await getMainKeyboard(telegramId);
                bot.sendMessage(chatId, 'Выберите действие:', newKeyboard);
            }, 1000);
            
        } else if (data === 'reset_start_existing') {
            bot.editMessageText(
                `📚 Укажите, сколько дней плана вы уже прочитали (от 1 до 365):\n\n` +
                `Например, если вы прочитали 50 дней, напишите: 50\n\n` +
                `💡 Это поможет правильно настроить ваш прогресс после сброса.`,
                {
                    chat_id: chatId,
                    message_id: message.message_id,
                    reply_markup: { inline_keyboard: [] }
                }
            );
            
            // Устанавливаем состояние ожидания числа для сброшенного пользователя
            bot.once('message', async (msg) => {
                if (msg.from.id === telegramId && msg.chat.id === chatId) {
                    const dayNumber = parseInt(msg.text);
                    if (dayNumber >= 1 && dayNumber <= 365) {
                        await createUser(telegramId, username, firstName, dayNumber + 1);
                        // Вычисляем правильную дату начала (dayNumber дней назад)
                        const actualStartDate = moment().subtract(dayNumber, 'days').format('DD.MM.YYYY');
                        bot.sendMessage(chatId,
                            `✅ Отлично! Ваш прогресс восстановлен!\n\n` +
                            `📊 Прочитано дней: ${dayNumber}\n` +
                            `📖 Продолжите с ${dayNumber + 1} дня плана\n` +
                            `📅 Дата начала: ${actualStartDate}\n\n` +
                            `🔔 Каждый день в 6:00 утра я буду напоминать вам о чтении.\n` +
                            `⚙️ Время можно изменить в настройках.\n\n` +
                            `🙏 Благословений в изучении Слова Божьего!`,
                            mainKeyboard
                        );
                    } else {
                        bot.sendMessage(chatId, 
                            '❌ Пожалуйста, укажите число от 1 до 365.\n\n' +
                            'Попробуйте еще раз или используйте кнопки меню.',
                            mainKeyboard
                        );
                    }
                }
            });
        }
        
        // Обработка настройки времени уведомлений
        else if (data.startsWith('set_time_')) {
            const time = data.replace('set_time_', '');
            try {
                await updateUserNotificationTime(telegramId, time);
                bot.editMessageText(
                    `✅ Время уведомлений изменено на ${time}\n\n` +
                    `Теперь я буду присылать напоминания в ${time} каждый день.`,
                    {
                        chat_id: chatId,
                        message_id: message.message_id,
                        reply_markup: {
                            inline_keyboard: [
                                [{ text: '🔙 Назад к настройкам', callback_data: 'back_to_settings' }]
                            ]
                        }
                    }
                );
            } catch (error) {
                console.error('Ошибка при обновлении времени:', error);
                bot.sendMessage(chatId, 'Ошибка при сохранении настроек. Попробуйте позже.');
            }
        }
        
        // Обработка настройки часового пояса
        else if (data.startsWith('set_timezone_')) {
            const timezone = data.replace('set_timezone_', '');
            try {
                await updateUserTimezone(telegramId, timezone);
                bot.editMessageText(
                    `✅ Часовой пояс изменен на ${timezone}\n\n` +
                    `Уведомления будут приходить по времени вашего часового пояса.`,
                    {
                        chat_id: chatId,
                        message_id: message.message_id,
                        reply_markup: {
                            inline_keyboard: [
                                [{ text: '🔙 Назад к настройкам', callback_data: 'back_to_settings' }]
                            ]
                        }
                    }
                );
            } catch (error) {
                console.error('Ошибка при обновлении часового пояса:', error);
                bot.sendMessage(chatId, 'Ошибка при сохранении настроек. Попробуйте позже.');
            }
        }
        
        // Обработка кнопки "Назад к настройкам"
        else if (data === 'back_to_settings') {
            bot.editMessageText(
                'Настройки:',
                {
                    chat_id: chatId,
                    message_id: message.message_id,
                    reply_markup: settingsKeyboard.reply_markup
                }
            );
        }
        
    } catch (error) {
        console.error('Ошибка при обработке callback:', error);
        bot.sendMessage(chatId, 'Произошла ошибка. Попробуйте позже.');
    }
    
    bot.answerCallbackQuery(callbackQuery.id);
});

// Обработка текстовых сообщений
bot.on('message', async (msg) => {
    if (msg.text && !msg.text.startsWith('/')) {
        const chatId = msg.chat.id;
        const telegramId = msg.from.id;
        const text = msg.text;

        try {
            const user = await getUser(telegramId);
            if (!user) {
                bot.sendMessage(chatId, 'Пожалуйста, начните с команды /start');
                return;
            }

            switch (text) {
                case '📖 Сегодняшнее чтение':
                    await handleTodayReading(chatId, user);
                    break;
                    
                case '✅ Отметить прочитанным':
                case '❌ Снять отметку':
                    await handleMarkAsRead(chatId, telegramId, user);
                    // Обновляем клавиатуру после изменения статуса
                    const updatedKeyboard = await getMainKeyboard(telegramId);
                    bot.sendMessage(chatId, 'Клавиатура обновлена:', updatedKeyboard);
                    break;
                    
                case '📊 Мой прогресс':
                    await handleMyProgress(chatId, telegramId);
                    break;
                    
                case '👥 Прогресс группы':
                    await handleGroupProgress(chatId);
                    break;
                    
                case '⚙️ Настройки':
                    bot.sendMessage(chatId, 'Настройки:', settingsKeyboard);
                    break;
                    
                case '🔙 Назад':
                    const backKeyboard = await getMainKeyboard(telegramId);
                    bot.sendMessage(chatId, 'Главное меню:', backKeyboard);
                    break;
                    
                case '❓ Помощь':
                    await handleHelp(chatId);
                    break;
                    
                case '🔄 Сбросить прогресс':
                    await handleResetProgress(chatId, telegramId);
                    break;
                    
                case '🔔 Время уведомлений':
                    await handleNotificationTime(chatId, telegramId);
                    break;
                    
                case '🌍 Часовой пояс':
                    await handleTimezone(chatId, telegramId);
                    break;
                    
                default:
                    const defaultKeyboard = await getMainKeyboard(telegramId);
                    bot.sendMessage(chatId, 'Используйте кнопки меню для навигации.', defaultKeyboard);
            }
        } catch (error) {
            console.error('Ошибка при обработке сообщения:', error);
            bot.sendMessage(chatId, 'Произошла ошибка. Попробуйте позже.');
        }
    }
});

// Функции обработчики
async function handleTodayReading(chatId, user) {
    // Вычисляем актуальный день на основе даты начала
    const actualCurrentDay = getActualCurrentDay(user);
    let currentDay = user.current_day;
    
    // Если актуальный день больше текущего дня пользователя, обновляем
    if (actualCurrentDay > currentDay && actualCurrentDay <= 365) {
        currentDay = actualCurrentDay;
        await updateUserCurrentDay(user.telegram_id, currentDay);
        user.current_day = currentDay; // Обновляем локальный объект
    }
    
    if (currentDay > 365) {
        bot.sendMessage(chatId, 
            '🎉 Поздравляем! Вы завершили годовой план чтения Библии!\n\n' +
            'Вы можете начать заново или продолжить изучение по своему усмотрению.',
            {
                reply_markup: {
                    inline_keyboard: [
                        [{ text: '🔄 Начать заново', callback_data: 'restart_plan' }]
                    ]
                }
            }
        );
        return;
    }

    const todayReading = readingPlan[currentDay - 1];
    if (todayReading) {
        // Показываем сегодняшнюю дату
        const todayDate = moment().format('DD.MM.YYYY');
        
        // Проверяем, прочитан ли уже этот день
        const isCompleted = await isDayCompleted(user.telegram_id, currentDay);
        
        // Проверяем, наступил ли новый день
        const isNewDay = actualCurrentDay > user.current_day;
        
        const message = 
            `📖 День ${currentDay} из 365\n\n` +
            `📅 ${todayDate}\n\n` +
            `📚 Сегодняшнее чтение:\n` +
            `${todayReading.reading}\n\n` +
            `💭 ${todayReading.theme || 'Размышление о прочитанном'}\n\n` +
            `🙏 Не забудьте помолиться и провести время с Богом, чтобы наполнить день Его присутствием и любовью!` +
            (isCompleted ? '\n\n✅ Этот день уже отмечен как прочитанный!' : '\n\n📝 Используйте кнопку "Отметить прочитанным" для отметки дня.') +
            (isNewDay ? '\n\n🌅 Новый день - новые возможности для изучения Слова Божьего!' : '');
            
        bot.sendMessage(chatId, message);
    } else {
        bot.sendMessage(chatId, 'Ошибка загрузки плана чтения. Попробуйте позже.');
    }
}

async function handleMarkAsRead(chatId, telegramId, user) {
    // Вычисляем актуальный день на основе даты начала
    const actualCurrentDay = getActualCurrentDay(user);
    let currentDay = user.current_day;
    
    // Если актуальный день больше текущего дня пользователя, обновляем
    if (actualCurrentDay > currentDay && actualCurrentDay <= 365) {
        currentDay = actualCurrentDay;
        await updateUserCurrentDay(user.telegram_id, currentDay);
        user.current_day = currentDay;
    }
    
    if (currentDay > 365) {
        bot.sendMessage(chatId, 'Вы уже завершили годовой план чтения! 🎉');
        return;
    }

    try {
        // Проверяем, не отмечен ли уже день
        const isAlreadyCompleted = await isDayCompleted(telegramId, currentDay);
        
        if (isAlreadyCompleted) {
          // Если день уже отмечен, снимаем отметку
            await removeReadingProgress(telegramId, currentDay);
            
            const message = 
                `❌ Отметка с дня ${currentDay} снята.\n\n` +
                `📖 Вы можете отметить день снова после прочтения.`;
                
            bot.sendMessage(chatId, message);
        } else {
            // Если день не отмечен, отмечаем его
              await updateUserProgress(telegramId, currentDay);
            
            const message = 
                `✅ Отлично! День ${currentDay} отмечен как прочитанный!\n\n` +
                `🌟 Продолжайте в том же духе!\n\n` +
                `🙏 Благословений вам в изучении Слова Божьего!`;
                
            bot.sendMessage(chatId, message);
            
            // Уведомление в группу
            if (GROUP_CHAT_ID && GROUP_CHAT_ID !== 'YOUR_GROUP_CHAT_ID_HERE') {
                const groupMessage = 
                    `📖 ${user.first_name} завершил(а) чтение дня ${currentDay}!\n` +
                    `🎉 Поддержим друг друга в изучении Писания!`;
                
                bot.sendMessage(GROUP_CHAT_ID, groupMessage);
            }
        }
        
    } catch (error) {
        console.error('Ошибка при работе с прогрессом:', error);
        bot.sendMessage(chatId, 'Ошибка при сохранении прогресса. Попробуйте позже.');
    }
}

async function handleMyProgress(chatId, telegramId) {
    try {
        const user = await getUser(telegramId);
        const progress = await getUserProgress(telegramId);
        
        const totalDays = progress.length;
        const currentDay = user.current_day;
        const percentage = Math.round((totalDays / 365) * 100);
        
        const startDate = moment(user.start_date);
        const daysSinceStart = moment().diff(startDate, 'days') + 1;
        
        let message = 
            `📊 Ваш прогресс чтения Библии\n\n` +
            `👤 ${user.first_name}\n` +
            `📅 Начали: ${startDate.format('DD.MM.YYYY')}\n` +
            `📖 Текущий день: ${currentDay > 365 ? '365 (завершено!)' : currentDay}\n` +
            `✅ Прочитано дней: ${totalDays}\n` +
            `📈 Прогресс: ${percentage}%\n` +
            `⏱️ Дней с начала: ${daysSinceStart}\n\n`;
            
        // Прогресс-бар
        const progressBar = '█'.repeat(Math.floor(percentage / 5)) + '░'.repeat(20 - Math.floor(percentage / 5));
        message += `[${progressBar}] ${percentage}%\n\n`;
        
        if (currentDay <= 365) {
            const remaining = 365 - totalDays;
            message += `🎯 Осталось дней: ${remaining}\n`;
            
            if (daysSinceStart > totalDays) {
                const behind = daysSinceStart - totalDays;
                message += `⚠️ Отставание: ${behind} дней\n`;
            } else if (totalDays > daysSinceStart) {
                const ahead = totalDays - daysSinceStart;
                message += `🚀 Опережение: ${ahead} дней\n`;
            } else {
                message += `✅ Вы идете по плану!\n`;
            }
        } else {
            message += `🎉 План завершен! Поздравляем!\n`;
        }
        
        bot.sendMessage(chatId, message);
        
    } catch (error) {
        console.error('Ошибка при получении прогресса:', error);
        bot.sendMessage(chatId, 'Ошибка при загрузке прогресса. Попробуйте позже.');
    }
}

async function handleGroupProgress(chatId) {
    try {
        const allProgress = await getAllUsersProgress();
        
        if (allProgress.length === 0) {
            bot.sendMessage(chatId, 'Пока нет данных о прогрессе группы.');
            return;
        }
        
        let message = '👥 Прогресс группы по чтению Библии\n\n';
        
        allProgress.forEach((user, index) => {
            const percentage = Math.round((user.completed_days / 365) * 100);
            const medal = index === 0 ? '🥇' : index === 1 ? '🥈' : index === 2 ? '🥉' : '📖';
            
            message += 
                `${medal} ${user.first_name}\n` +
                `   📊 ${user.completed_days}/365 дней (${percentage}%)\n` +
                `   📅 День плана: ${user.current_day > 365 ? '365 ✅' : user.current_day}\n\n`;
        });
        
        message += '🙏 Поддерживайте друг друга в изучении Слова Божьего!';
        
        bot.sendMessage(chatId, message);
        
    } catch (error) {
        console.error('Ошибка при получении прогресса группы:', error);
        bot.sendMessage(chatId, 'Ошибка при загрузке прогресса группы. Попробуйте позже.');
    }
}

async function handleHelp(chatId) {
    const helpMessage = 
        `❓ Помощь по использованию бота\n\n` +
        `📖 Сегодняшнее чтение - показывает план на сегодня\n` +
        `✅ Отметить прочитанным - отмечает день как завершенный\n` +
        `📊 Мой прогресс - показывает вашу статистику\n` +
        `👥 Прогресс группы - статистика всех участников\n` +
        `⚙️ Настройки - изменение времени уведомлений\n\n` +
        `🔔 Уведомления приходят каждый день в 6:00\n` +
        `🌍 Время можно изменить в настройках\n\n` +
        `📚 План рассчитан на 365 дней\n` +
        `🙏 Каждый день включает чтение и молитву\n\n` +
        `❓ Если есть вопросы, обратитесь к администратору.`;
        
    bot.sendMessage(chatId, helpMessage);
}

async function handleNotificationTime(chatId, telegramId) {
    try {
        const settings = await getUserNotificationSettings(telegramId);
        const currentTime = settings ? settings.notification_time : '06:00';
        
        const message = 
            `🔔 Настройка времени уведомлений\n\n` +
            `⏰ Текущее время: ${currentTime}\n\n` +
            `Выберите новое время для ежедневных напоминаний:`;
            
        const timeKeyboard = {
            reply_markup: {
                inline_keyboard: [
                    [
                        { text: '🌅 06:00', callback_data: 'set_time_06:00' },
                        { text: '🌄 07:00', callback_data: 'set_time_07:00' },
                        { text: '☀️ 08:00', callback_data: 'set_time_08:00' }
                    ],
                    [
                        { text: '🌞 09:00', callback_data: 'set_time_09:00' },
                        { text: '☀️ 10:00', callback_data: 'set_time_10:00' },
                        { text: '🌤️ 11:00', callback_data: 'set_time_11:00' }
                    ],
                    [
                        { text: '🌇 18:00', callback_data: 'set_time_18:00' },
                        { text: '🌆 19:00', callback_data: 'set_time_19:00' },
                        { text: '🌃 20:00', callback_data: 'set_time_20:00' }
                    ],
                    [
                        { text: '🌙 21:00', callback_data: 'set_time_21:00' },
                        { text: '🌚 22:00', callback_data: 'set_time_22:00' }
                    ],
                    [
                        { text: '🔙 Назад к настройкам', callback_data: 'back_to_settings' }
                    ]
                ]
            }
        };
        
        bot.sendMessage(chatId, message, timeKeyboard);
        
    } catch (error) {
        console.error('Ошибка при получении настроек уведомлений:', error);
        bot.sendMessage(chatId, 'Ошибка при загрузке настроек. Попробуйте позже.');
    }
}

async function handleTimezone(chatId, telegramId) {
    try {
        const settings = await getUserNotificationSettings(telegramId);
        const currentTimezone = settings ? settings.timezone : 'Europe/Moscow';
        
        const message = 
            `🌍 Настройка часового пояса\n\n` +
            `⏰ Текущий часовой пояс: ${currentTimezone}\n\n` +
            `Выберите ваш часовой пояс:`;
            
        const timezoneKeyboard = {
            reply_markup: {
                inline_keyboard: [
                    [
                        { text: '🇷🇺 Москва (UTC+3)', callback_data: 'set_timezone_Europe/Moscow' },
                        { text: '🇷🇺 Екатеринбург (UTC+5)', callback_data: 'set_timezone_Asia/Yekaterinburg' }
                    ],
                    [
                        { text: '🇷🇺 Новосибирск (UTC+7)', callback_data: 'set_timezone_Asia/Novosibirsk' },
                        { text: '🇷🇺 Красноярск (UTC+7)', callback_data: 'set_timezone_Asia/Krasnoyarsk' }
                    ],
                    [
                        { text: '🇷🇺 Иркутск (UTC+8)', callback_data: 'set_timezone_Asia/Irkutsk' },
                        { text: '🇷🇺 Владивосток (UTC+10)', callback_data: 'set_timezone_Asia/Vladivostok' }
                    ],
                    [
                        { text: '🇺🇦 Киев (UTC+2)', callback_data: 'set_timezone_Europe/Kiev' },
                        { text: '🇧🇾 Минск (UTC+3)', callback_data: 'set_timezone_Europe/Minsk' }
                    ],
                    [
                        { text: '🇰🇿 Алматы (UTC+6)', callback_data: 'set_timezone_Asia/Almaty' },
                        { text: '🇺🇿 Ташкент (UTC+5)', callback_data: 'set_timezone_Asia/Tashkent' }
                    ],
                    [
                        { text: '🔙 Назад к настройкам', callback_data: 'back_to_settings' }
                    ]
                ]
            }
        };
        
        bot.sendMessage(chatId, message, timezoneKeyboard);
        
    } catch (error) {
        console.error('Ошибка при получении настроек часового пояса:', error);
        bot.sendMessage(chatId, 'Ошибка при загрузке настроек. Попробуйте позже.');
    }
}

async function handleResetProgress(chatId, telegramId) {
    try {
        const user = await getUser(telegramId);
        if (!user) {
            bot.sendMessage(chatId, 'Пользователь не найден. Начните с команды /start');
            return;
        }

        bot.sendMessage(chatId, 
            `⚠️ Вы уверены, что хотите сбросить весь прогресс?\n\n` +
            `Это действие:\n` +
            `• Удалит всю историю чтения\n` +
            `• Сбросит текущий день на 1\n` +
            `• Установит новую дату начала\n\n` +
            `❗ Это действие нельзя отменить!`,
            {
                reply_markup: {
                    inline_keyboard: [
                        [
                            { text: '✅ Да, сбросить', callback_data: 'confirm_reset' },
                            { text: '❌ Отмена', callback_data: 'cancel_reset' }
                        ]
                    ]
                }
            }
        );
    } catch (error) {
        console.error('Ошибка при сбросе прогресса:', error);
        bot.sendMessage(chatId, 'Произошла ошибка. Попробуйте позже.');
    }
}

function resetUserProgress(telegramId, username, firstName) {
    return new Promise((resolve, reject) => {
        db.serialize(() => {
            // Удаляем весь прогресс чтения
            db.run('DELETE FROM reading_progress WHERE user_id = ?', [telegramId], (err) => {
                if (err) {
                    console.error('Ошибка при удалении прогресса:', err);
                    reject(err);
                    return;
                }
                console.log(`Прогресс чтения пользователя ${telegramId} удален`);
            });

            // Помечаем пользователя как неактивного (временно)
            // Он будет переактивирован при выборе нового старта
            db.run(
                'UPDATE users SET is_active = 0 WHERE telegram_id = ?',
                [telegramId],
                function(err) {
                    if (err) {
                        console.error('Ошибка при обновлении пользователя:', err);
                        reject(err);
                    } else {
                        console.log(`Пользователь ${telegramId} подготовлен к сбросу`);
                        resolve(this.changes);
                    }
                }
            );
        });
    });
}

// Ежедневные уведомления
cron.schedule('0 6 * * *', async () => {
    console.log('Отправка ежедневных уведомлений...');
    
    try {
        db.all('SELECT * FROM users WHERE is_active = 1', async (err, users) => {
            if (err) {
                console.error('Ошибка при получении пользователей:', err);
                return;
            }
            
            for (const user of users) {
                try {
                    const currentDay = user.current_day;
                    
                    if (currentDay <= 365) {
                        const todayReading = readingPlan[currentDay - 1];
                        
                        const message = 
                            `🌅 Доброе утро, ${user.first_name}!\n\n` +
                            `📖 Не забудьте сегодня почитать Писание и помолиться!\n` +
                            `🙏 Проведите время с Богом, чтобы наполнить день Его присутствием и любовью, чтобы передать её тем, кто рядом.\n\n` +
                            `📚 День ${currentDay}: ${todayReading ? todayReading.reading : 'План чтения'}\n\n` +
                            `✨ Благословенного дня!`;
                            
                        await bot.sendMessage(user.telegram_id, message, mainKeyboard);
                    }
                    
                    // Небольшая задержка между отправками
                    await new Promise(resolve => setTimeout(resolve, 100));
                    
                } catch (error) {
                    console.error(`Ошибка при отправке уведомления пользователю ${user.telegram_id}:`, error);
                }
            }
        });
    } catch (error) {
        console.error('Ошибка при отправке ежедневных уведомлений:', error);
    }
});

// Обработка ошибок
bot.on('error', (error) => {
    console.error('Ошибка бота:', error);
});

if (!useWebhook) {
    bot.on('polling_error', (error) => {
        console.error('Ошибка polling:', error);
    });
}

// Вебхук обработчик для продакшена
if (useWebhook) {
    app.post(`/bot${BOT_TOKEN}`, (req, res) => {
        try {
            bot.processUpdate(req.body);
            res.sendStatus(200);
        } catch (error) {
            console.error('Ошибка обработки webhook:', error);
            res.sendStatus(500);
        }
    });
}

// Health check endpoint
app.get('/health', (req, res) => {
    res.json({ 
        status: 'OK', 
        timestamp: new Date().toISOString(),
        mode: useWebhook ? 'webhook' : 'polling',
        webhook_url: useWebhook ? WEBHOOK_URL : null
    });
});

// Root endpoint
app.get('/', (req, res) => {
    res.json({ 
        message: 'Bible Reading Bot is running!',
        status: 'active',
        mode: useWebhook ? 'webhook' : 'polling',
        webhook_url: useWebhook ? WEBHOOK_URL : null,
        uptime: process.uptime()
    });
});

// Ping endpoint для предотвращения засыпания
app.get('/ping', (req, res) => {
    res.json({ 
        pong: true, 
        timestamp: new Date().toISOString(),
        uptime: process.uptime()
    });
});

// Webhook info endpoint
app.get('/webhook-info', async (req, res) => {
    if (!useWebhook) {
        return res.json({ error: 'Webhook mode not enabled' });
    }
    
    try {
        const webhookInfo = await bot.getWebHookInfo();
        res.json(webhookInfo);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Stats endpoint для мониторинга
app.get('/stats', async (req, res) => {
    try {
        const uptime = Math.floor(process.uptime());
        const hours = Math.floor(uptime / 3600);
        const minutes = Math.floor((uptime % 3600) / 60);
        
        const userCount = await new Promise((resolve, reject) => {
            db.get("SELECT COUNT(*) as count FROM users WHERE is_active = 1", (err, row) => {
                if (err) reject(err);
                else resolve(row.count);
            });
        });
        
        const progressCount = await new Promise((resolve, reject) => {
            db.get("SELECT COUNT(*) as count FROM reading_progress", (err, row) => {
                if (err) reject(err);
                else resolve(row.count);
            });
        });
        
        const today = moment().format('YYYY-MM-DD');
        const todayProgress = await new Promise((resolve, reject) => {
            db.get("SELECT COUNT(*) as count FROM reading_progress WHERE date = ?", [today], (err, row) => {
                if (err) reject(err);
                else resolve(row.count);
            });
        });
        
        res.json({
            status: 'active',
            uptime: `${hours}h ${minutes}m`,
            uptime_seconds: uptime,
            users: userCount,
            total_progress_records: progressCount,
            today_readings: todayProgress,
            memory_usage_mb: Math.round(process.memoryUsage().heapUsed / 1024 / 1024),
            mode: useWebhook ? 'webhook' : 'polling',
            environment: NODE_ENV,
            timestamp: new Date().toISOString()
        });
        
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Функция установки вебхука
async function setupWebhook() {
    if (!useWebhook || !WEBHOOK_URL) return;
    
    try {
        // Сначала удаляем старый вебхук
        await bot.deleteWebHook();
        console.log('🗑️ Старый webhook удален');
        
        // Устанавливаем новый вебхук
        const webhookUrl = `${WEBHOOK_URL}/bot${BOT_TOKEN}`;
        await bot.setWebHook(webhookUrl);
        console.log(`✅ Webhook установлен: ${webhookUrl}`);
        
        // Проверяем статус вебхука
        const webhookInfo = await bot.getWebHookInfo();
        console.log('📊 Webhook info:', {
            url: webhookInfo.url,
            has_custom_certificate: webhookInfo.has_custom_certificate,
            pending_update_count: webhookInfo.pending_update_count
        });
        
    } catch (error) {
        console.error('❌ Ошибка установки webhook:', error);
    }
}

// Функция для отправки ежедневных напоминаний
async function sendDailyNotifications() {
    try {
        console.log('🔔 Проверка ежедневных уведомлений...');
        
        // Получаем всех активных пользователей с их настройками уведомлений
        const users = await new Promise((resolve, reject) => {
            db.all(`
                SELECT u.telegram_id, u.first_name, u.current_day, u.start_date,
                       ns.time, ns.timezone, ns.enabled
                FROM users u
                LEFT JOIN notification_settings ns ON u.telegram_id = ns.user_id
                WHERE u.is_active = 1
            `, (err, rows) => {
                if (err) reject(err);
                else resolve(rows);
            });
        });
        
        const currentTime = moment().format('HH:mm');
        let notificationsSent = 0;
        
        for (const user of users) {
            // Настройки уведомлений по умолчанию
            const notificationTime = user.time || '06:00';
            const timezone = user.timezone || 'Europe/Moscow';
            const enabled = user.enabled !== 0; // по умолчанию включены
            
            if (!enabled) continue;
            
            // Проверяем время в часовом поясе пользователя  
            const userCurrentTime = moment().tz(timezone).format('HH:mm');
            
            if (userCurrentTime === notificationTime) {
                // Вычисляем актуальный день для пользователя
                const actualCurrentDay = getActualCurrentDay(user);
                let currentDay = user.current_day;
                
                // Обновляем день если нужно
                if (actualCurrentDay > currentDay && actualCurrentDay <= 365) {
                    currentDay = actualCurrentDay;
                    await updateUserCurrentDay(user.telegram_id, currentDay);
                }
                
                if (currentDay <= 365) {
                    // Загружаем план чтения
                    const readingPlan = JSON.parse(fs.readFileSync('./reading_plan.json', 'utf8'));
                    const todayReading = readingPlan.find(day => day.day === currentDay);
                    
                    if (todayReading) {
                        const message = 
                            `🌅 Доброе утро, ${user.first_name}!\n\n` +
                            `📅 День ${currentDay} плана чтения\n` +
                            `📚 ${todayReading.reading}\n\n` +
                            `✨ Благословенного дня в изучении Слова Божьего!`;
                            
                        try {
                            await bot.sendMessage(user.telegram_id, message, await getMainKeyboard(user.telegram_id));
                            notificationsSent++;
                            console.log(`📤 Уведомление отправлено: ${user.first_name} (День ${currentDay})`);
                            
                            // Небольшая задержка между отправками
                            await new Promise(resolve => setTimeout(resolve, 100));
                        } catch (error) {
                            console.error(`❌ Ошибка отправки уведомления пользователю ${user.telegram_id}:`, error.message);
                        }
                    }
                }
            }
        }
        
        if (notificationsSent > 0) {
            console.log(`✅ Отправлено уведомлений: ${notificationsSent}`);
        }
        
    } catch (error) {
        console.error('❌ Ошибка при отправке ежедневных уведомлений:', error);
    }
}

// Настройка cron job для ежедневных уведомлений (проверка каждую минуту)
cron.schedule('* * * * *', sendDailyNotifications);
console.log('📅 Cron job для ежедневных уведомлений активирован (проверка каждую минуту)');

// Heartbeat механизм для имитации активности
if (NODE_ENV === 'production') {
    let heartbeatCounter = 0;
    
    const heartbeat = async () => {
        heartbeatCounter++;
        const uptime = Math.floor(process.uptime());
        const hours = Math.floor(uptime / 3600);
        const minutes = Math.floor((uptime % 3600) / 60);
        
        try {
            // Получаем статистику пользователей для имитации активности
            const userCount = await new Promise((resolve, reject) => {
                db.get("SELECT COUNT(*) as count FROM users WHERE is_active = 1", (err, row) => {
                    if (err) reject(err);
                    else resolve(row.count);
                });
            });
            
            // Получаем статистику прогресса
            const progressCount = await new Promise((resolve, reject) => {
                db.get("SELECT COUNT(*) as count FROM reading_progress", (err, row) => {
                    if (err) reject(err);
                    else resolve(row.count);
                });
            });
            
            console.log(`💓 Heartbeat #${heartbeatCounter} | Uptime: ${hours}h ${minutes}m | Users: ${userCount} | Progress records: ${progressCount} | Memory: ${Math.round(process.memoryUsage().heapUsed / 1024 / 1024)}MB`);
            
            // Каждые 30 минут выводим более подробную статистику
            if (heartbeatCounter % 6 === 0) {
                const today = moment().format('YYYY-MM-DD');
                const todayProgress = await new Promise((resolve, reject) => {
                    db.get("SELECT COUNT(*) as count FROM reading_progress WHERE date = ?", [today], (err, row) => {
                        if (err) reject(err);
                        else resolve(row.count);
                    });
                });
                
                console.log(`📊 Extended stats | Today's readings: ${todayProgress} | Mode: ${useWebhook ? 'webhook' : 'polling'} | Environment: ${NODE_ENV}`);
            }
            
        } catch (error) {
            console.log(`💓 Heartbeat #${heartbeatCounter} | Uptime: ${hours}h ${minutes}m | Error getting stats: ${error.message}`);
        }
    };
    
    // Запускаем heartbeat каждые 5 минут
    setInterval(heartbeat, 5 * 60 * 1000);
    
    // Первый heartbeat через 2 минуты после старта
    setTimeout(heartbeat, 2 * 60 * 1000);
    
    // Дополнительный keep-alive через HTTP запросы (каждые 14 минут)
    if (useWebhook && WEBHOOK_URL) {
        const httpKeepAlive = () => {
            setInterval(() => {
                const https = require('https');
                const url = `${WEBHOOK_URL}/ping`;
                
                https.get(url, (res) => {
                    console.log(`🏓 HTTP Keep-alive: ${res.statusCode} | ${new Date().toLocaleTimeString()}`);
                }).on('error', (err) => {
                    console.log(`🏓 HTTP Keep-alive error: ${err.message}`);
                });
            }, 14 * 60 * 1000); // 14 минут
        };
        
        // Запускаем HTTP keep-alive через 10 минут после старта
        setTimeout(httpKeepAlive, 10 * 60 * 1000);
    }
}

// Запуск HTTP сервера
app.listen(PORT, async () => {
    console.log(`🌐 HTTP сервер запущен на порту ${PORT}`);
    console.log('🤖 Bible Reading Bot запущен!');
    console.log('📖 Готов помогать в изучении Священного Писания!');
    
    if (useWebhook) {
        console.log(`🔗 Webhook mode: ${WEBHOOK_URL}/bot${BOT_TOKEN}`);
        await setupWebhook();
        
        if (NODE_ENV === 'production') {
            console.log('💓 Heartbeat механизм активирован (каждые 5 мин)');
            console.log('🏓 HTTP Keep-alive активирован (каждые 14 мин)');
        }
    } else {
        console.log('🔄 Polling mode активен');
        if (NODE_ENV === 'production') {
            console.log('💓 Heartbeat механизм активирован (каждые 5 мин)');
        }
    }
});