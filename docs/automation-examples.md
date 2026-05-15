# Automation Examples — 5 Use Cases

Bu dosya, `automations.json`'a eklenebilecek hazır otomasyon konfigürasyonlarını gösterir.
Her case için Composio trigger + action pair tanımlanmıştır.

> **Not:** Belirtilen ticari uygulamaların (Twilio, HubSpot, vs.) yerine
> Composio'nun desteklediği açık kaynak alternatifleri de kullanılabilir.

---

## Case 1 — B2B Lead Operasyonu

**Akış:** LinkedIn yeni bağlantı / Apollo lead → agent ile zenginleştir + CRM'e yaz + Instantly/Smartlead kampanyasını tetikle

```json
{
  "id": "auto_b2b_lead_pipeline",
  "triggerSlug": "LINKEDIN_CONNECTION_ADDED_EVENT",
  "triggerConfig": {},
  "userId": "secure-openclaw",
  "action": {
    "type": "agent_invoke",
    "platform": "telegram",
    "chat_id": "YOUR_CHAT_ID",
    "task_template": "Yeni B2B lead geldi. Şu adımları sırasıyla yap:\n1. {{full_name}} ({{company}}, {{title}}) için Apollo veya ZoomInfo'dan şirket ve kişi verisini zenginleştir.\n2. Sektör ({{industry}}), unvan ({{title}}) ve şirket büyüklüğüne göre lead'i segmentlere ayır.\n3. HubSpot CRM'e aşağıdaki bilgilerle yeni contact oluştur: ad={{full_name}}, şirket={{company}}, e-posta={{email}}.\n4. Uygunsa Instantly veya Smartlead'de cold outreach sırası için etiketle.\n5. Sonucu kısaca raporla."
  },
  "description": "LinkedIn yeni bağlantı → B2B lead pipeline",
  "createdAt": 0
}
```

---

## Case 2 — Emlak Lead Yönetimi (Google Sheets merkezli)

**Akış:** Google Sheets call outcome güncellenince → lead puanla (Hot/Warm/Cold) → SMS (Twilio) + e-posta (Gmail) gönder

### 2a — Sheets'e puan yaz
```json
{
  "id": "auto_property_lead_score",
  "triggerSlug": "GOOGLESHEETS_ROW_UPDATED_EVENT",
  "triggerConfig": {
    "spreadsheet_id": "YOUR_SPREADSHEET_ID",
    "worksheet_id": "Sheet1"
  },
  "userId": "secure-openclaw",
  "action": {
    "type": "sheets_update",
    "spreadsheet_id": "YOUR_SPREADSHEET_ID",
    "range": "H{{row_number}}",
    "write_score": true,
    "scoring_rules": {
      "interested_keywords": ["interested", "callback", "evet", "takip"],
      "not_interested_keywords": ["not interested", "wrong", "hayır", "remove"],
      "hot_min_calls": 1
    }
  },
  "description": "Call outcome güncellenince Hot/Warm/Cold puanla"
}
```

### 2b — SMS gönder
```json
{
  "id": "auto_property_lead_sms",
  "triggerSlug": "GOOGLESHEETS_ROW_UPDATED_EVENT",
  "triggerConfig": {
    "spreadsheet_id": "YOUR_SPREADSHEET_ID",
    "worksheet_id": "Sheet1"
  },
  "userId": "secure-openclaw",
  "action": {
    "type": "sms_notify",
    "to": "{{phone}}",
    "from": "+1XXXXXXXXXX",
    "message_template": "Merhaba {{first_name}}, {{property_address}} hakkında konuştuğumuzu hatırlıyoruz. Size uygun yeni fırsatlarımız var — ilgilenir misiniz?"
  },
  "description": "Güncelleme sonrası lead'e otomatik SMS"
}
```

### 2c — E-posta gönder
```json
{
  "id": "auto_property_lead_email",
  "triggerSlug": "GOOGLESHEETS_ROW_UPDATED_EVENT",
  "triggerConfig": {
    "spreadsheet_id": "YOUR_SPREADSHEET_ID",
    "worksheet_id": "Sheet1"
  },
  "userId": "secure-openclaw",
  "action": {
    "type": "email_notify",
    "to": "{{email}}",
    "subject": "{{property_address}} — Sizin İçin Hazırladığımız Fırsatlar",
    "message_template": "Merhaba {{first_name}},\n\n{{property_address}} mülküyle ilgilendiğiniz için teşekkür ederiz. Yeni eşleşen listelemeler için sizi arayacağız.\n\nSaygılarımızla"
  },
  "description": "Güncelleme sonrası lead'e otomatik e-posta"
}
```

---

## Case 3 — Uçtan Uca Video Üretim Pipeline'ı

**Akış:** Kullanıcı video fikrini Telegram'a yazar → agent senaryo + sahne planı + video + seslendirme + final render üretir

Bu case doğrudan chat akışında çalışır; trigger değil, kullanıcı mesajı tetikler.
Bunun için özel bir sistem promptu örneği:

```json
{
  "id": "auto_video_pipeline",
  "triggerSlug": "WEBHOOK_TRIGGER",
  "triggerConfig": { "path": "/video-request" },
  "userId": "secure-openclaw",
  "action": {
    "type": "agent_invoke",
    "platform": "telegram",
    "chat_id": "YOUR_CHAT_ID",
    "task_template": "Kullanıcı video fikri gönderdi:\n\n{{video_idea}}\n\nŞu adımları otomatik yürüt:\n1. Sahne sahne video senaryosu yaz.\n2. Her sahne için görsel üretim komutu (Stability AI / RunwayML prompt) oluştur.\n3. Composio araçlarıyla video kliplerini üret.\n4. ElevenLabs veya Murf ile seslendirme ekle.\n5. Klipleri, seslendirmeyi, altyazıyı ve geçişleri birleştirip final videoyu render et.\n6. Final video URL'sini veya dosya yolunu bildir."
  },
  "description": "Video fikri → uçtan uca otomatik video üretimi"
}
```

---

## Case 4 — Outbound Pazarlama & Konuşan SMS Botu

**Akış:** Webflow form → Smartlead cold email kampanyası başlat + SMS gönder; lead SMS'e yanıt verince agent niyeti analiz et → intake form yönlendir → CRM'e aktar

### 4a — Yeni lead: email kampanyası + SMS başlat
```json
{
  "id": "auto_outbound_new_lead",
  "triggerSlug": "WEBFLOW_FORM_SUBMISSION_EVENT",
  "triggerConfig": { "site_id": "YOUR_WEBFLOW_SITE_ID" },
  "userId": "secure-openclaw",
  "action": {
    "type": "multi_notify",
    "channels": [
      {
        "type": "sms_notify",
        "to": "{{phone}}",
        "from": "+1XXXXXXXXXX",
        "message_template": "Merhaba {{first_name}}! Formu doldurduğunuz için teşekkürler. Size nasıl yardımcı olabiliriz?"
      },
      {
        "type": "crm_create_lead",
        "crm_tool": "HUBSPOTCRM_CREATE_CONTACT",
        "lead_properties": {
          "email": "{{email}}",
          "firstname": "{{first_name}}",
          "lastname": "{{last_name}}",
          "phone": "{{phone}}",
          "lifecyclestage": "lead"
        }
      }
    ]
  },
  "description": "Webflow form → SMS + CRM lead kaydı"
}
```

### 4b — SMS yanıtı gelince agent devreye girer
```json
{
  "id": "auto_outbound_sms_reply",
  "triggerSlug": "TWILIO_INCOMING_SMS_EVENT",
  "triggerConfig": { "phone_number": "+1XXXXXXXXXX" },
  "userId": "secure-openclaw",
  "action": {
    "type": "agent_invoke",
    "platform": "telegram",
    "chat_id": "YOUR_CHAT_ID",
    "task_template": "Gelen SMS yanıtı:\nGönderen: {{from}}\nMesaj: {{body}}\n\nYapılacaklar:\n1. Lead'in niyetini analiz et (ilgili / değil / daha fazla bilgi istiyor).\n2. İlgiliyse doğal bir SMS yanıtı oluştur ve TWILIO_SEND_SMS ile gönder.\n3. Yeterince nitelikli ise HubSpot'ta lifecycle stage'i 'marketingqualifiedlead' olarak güncelle.\n4. İlgisizse CRM'de 'unqualified' olarak etiketle."
  },
  "description": "Gelen SMS → agent niyet analizi ve CRM güncellemesi"
}
```

---

## Case 5 — TradingView Hisse Tarama + Telegram Uyarısı

**Akış:** TradingView webhook alert → indikatör koşullarını doğrula → Telegram'a anlık uyarı gönder

### 5a — Doğrudan Telegram mesajı (hızlı uyarı)
```json
{
  "id": "auto_tradingview_alert",
  "triggerSlug": "WEBHOOK_TRIGGER",
  "triggerConfig": { "path": "/tradingview-alert" },
  "userId": "secure-openclaw",
  "action": {
    "type": "telegram_message",
    "chat_id": "YOUR_CHAT_ID",
    "message_template": "📈 *TradingView Sinyal*\n\nHisse: *{{ticker}}*\nKoşul: {{condition}}\nFiyat: {{close}}\nZaman: {{time}}\n\nBorsa: {{exchange}}"
  },
  "description": "TradingView indikatör sinyali → anlık Telegram uyarısı"
}
```

### 5b — Agent ile zenginleştirilmiş analiz (isteğe bağlı)
```json
{
  "id": "auto_tradingview_analysis",
  "triggerSlug": "WEBHOOK_TRIGGER",
  "triggerConfig": { "path": "/tradingview-alert" },
  "userId": "secure-openclaw",
  "action": {
    "type": "agent_invoke",
    "platform": "telegram",
    "chat_id": "YOUR_CHAT_ID",
    "task_template": "TradingView'den sinyal geldi:\nHisse: {{ticker}}, Fiyat: {{close}}, Koşul: {{condition}}, Zaman: {{time}}\n\nYapılacaklar:\n1. Bu hisse için temel verileri (piyasa değeri, F/K, son haberler) hızlıca ara.\n2. Teknik sinyalin geçerliliğini kısaca değerlendir.\n3. Özet bir rapor hazırla ve Telegram'a gönder. Sadece koşulları sağlayanları raporla."
  },
  "description": "TradingView sinyal → agent analiz + zenginleştirilmiş Telegram raporu"
}
```

---

## Tüm Action Tipleri — Referans

| `action.type`      | Kullanıldığı Case | Composio Aracı / Adapter               |
|--------------------|-------------------|----------------------------------------|
| `slack_notify`     | Varsayılan        | `SLACK_SEND_MESSAGE`                   |
| `telegram_message` | Case 5            | Telegram adapter (doğrudan)            |
| `whatsapp_message` | —                 | WhatsApp adapter (doğrudan)            |
| `email_notify`     | Case 2, 4         | `GMAIL_SEND_EMAIL` / `SENDGRID_*`      |
| `sms_notify`       | Case 2, 4         | `TWILIO_SEND_SMS`                      |
| `crm_create_lead`  | Case 1, 4         | `HUBSPOTCRM_CREATE_CONTACT` / Close    |
| `sheets_update`    | Case 2            | `GOOGLESHEETS_UPDATE_SPREADSHEET_VALUE`|
| `multi_notify`     | Case 4            | Fan-out (birden fazla channel)         |
| `agent_invoke`     | Case 1, 3, 4, 5b  | Claude agent loop                      |
