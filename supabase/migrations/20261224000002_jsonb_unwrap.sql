-- 正式環境的 postgres.js 會把已經 JSON.stringify 過的參數再編碼一次，jsonb 欄位存成「字串」而不是物件／陣列
-- （開通精靈的 setup_checks 因此越存越大、檢查結果讀不到）。
-- 程式端已修正（prod.ts 的 json serializer），這裡再加一層保險：寫入時若頂層是字串，就解開成真正的 JSON。
-- 這幾個欄位頂層一律是物件或陣列，不會是合法的字串值。

create or replace function unwrap_jsonb_text(v jsonb) returns jsonb language plpgsql immutable as $$
begin
  -- 可能被編碼不只一次，最多解三層
  for i in 1..3 loop
    exit when v is null or jsonb_typeof(v) <> 'string';
    begin
      v := (v #>> '{}')::jsonb;
    exception when others then
      exit;
    end;
  end loop;
  return v;
end $$;

create or replace function line_channels_unwrap_jsonb() returns trigger language plpgsql as $$
begin
  new.setup_checks := unwrap_jsonb_text(new.setup_checks);
  new.rich_menu_ids := unwrap_jsonb_text(new.rich_menu_ids);
  new.usage := unwrap_jsonb_text(new.usage);
  return new;
end $$;
drop trigger if exists line_channels_unwrap_jsonb on line_channels;
create trigger line_channels_unwrap_jsonb before insert or update on line_channels for each row execute function line_channels_unwrap_jsonb();

create or replace function facilities_unwrap_jsonb() returns trigger language plpgsql as $$
begin
  new.open_rules := unwrap_jsonb_text(new.open_rules);
  return new;
end $$;
drop trigger if exists facilities_unwrap_jsonb on facilities;
create trigger facilities_unwrap_jsonb before insert or update on facilities for each row execute function facilities_unwrap_jsonb();

create or replace function fee_rules_unwrap_jsonb() returns trigger language plpgsql as $$
begin
  new.csv_mapping := unwrap_jsonb_text(new.csv_mapping);
  return new;
end $$;
drop trigger if exists fee_rules_unwrap_jsonb on fee_rules;
create trigger fee_rules_unwrap_jsonb before insert or update on fee_rules for each row execute function fee_rules_unwrap_jsonb();

create or replace function votes_unwrap_jsonb() returns trigger language plpgsql as $$
begin
  new.options := unwrap_jsonb_text(new.options);
  return new;
end $$;
drop trigger if exists votes_unwrap_jsonb on votes;
create trigger votes_unwrap_jsonb before insert or update on votes for each row execute function votes_unwrap_jsonb();
