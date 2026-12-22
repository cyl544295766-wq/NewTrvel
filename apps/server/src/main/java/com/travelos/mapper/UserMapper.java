package com.travelos.mapper;

import com.baomidou.mybatisplus.core.mapper.BaseMapper;
import com.travelos.entity.User;
import org.apache.ibatis.annotations.Mapper;

@Mapper
public interface UserMapper extends BaseMapper<User> {
  @org.apache.ibatis.annotations.Insert("INSERT INTO revoked_login_token(token_hash, expires_at) VALUES(#{hash}, to_timestamp(#{expiry})) ON CONFLICT DO NOTHING")
  void revoke(@org.apache.ibatis.annotations.Param("hash") String hash,
              @org.apache.ibatis.annotations.Param("expiry") long expiry);

  @org.apache.ibatis.annotations.Select("SELECT EXISTS(SELECT 1 FROM revoked_login_token WHERE token_hash=#{hash})")
  boolean revoked(@org.apache.ibatis.annotations.Param("hash") String hash);

  @org.apache.ibatis.annotations.Delete("DELETE FROM revoked_login_token WHERE expires_at < now() - interval '1 minute'")
  void purgeExpiredTokens();
}
