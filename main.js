import axios from 'axios'

const check = async () => {
  const res = await axios.get(
    'https://101hotels.com/main/cities/moskva/hotel_nikolskaya_moscow.html',
  )
  console.log(res)
}
check()
